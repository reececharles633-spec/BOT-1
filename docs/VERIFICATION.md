# Verification report

Everything below was executed in the build sandbox against the code in this repository.

## Automated gates

| Command | Result |
| --- | --- |
| `npm run typecheck` | **Clean** — 0 errors, `strict`, `noUnusedLocals`, `noUnusedParameters` |
| `npm run build` | **Clean** — ~560 kB bundle (175 kB gzip) |
| `npm run verify:protocol` | **17/17** — raw Deriv v3 protocol conformance against the simulator |
| `npm run verify:proxy` | **6/6** — Vite dev proxy forwards HTTP + WebSocket exactly as the browser needs |
| `npm test` | **62/62** across 4 suites |

### Test suites

| Suite | Count | What it proves |
| --- | --- | --- |
| `src/strategies/strategy.integration.test.ts` | 10 | The **real** `DerivSocket` → `StrategyManager` → `SpikeHunterStrategy` stack against a live simulator: reconnect/latency, auth, candles, tick→candle aggregation, direction enforcement, stake caps, halt switch, order → P/L → receipt, parallel kill switch, real-account consent |
| `src/components/render.test.tsx` | 27 | Every dashboard component mounts in jsdom and renders real state: connection indicators, account switcher, positions table with per-row close, receipts with slippage/win rate, strategy parameters, direction lock, manual ticket gating, log filters |
| `src/lib/ledger.test.ts` | 11 | Idempotency of the position/receipt reducers, including the two-path close race and reason-preference rules |
| `src/lib/indicators.test.ts` | 14 | Swing detection (incl. trailing-edge), zone clustering, candle aggregation, out-of-order bars, ATR |

## Bugs found and fixed during verification

These were real defects surfaced by the tests, not test-only issues:

1. **Simulator never echoed `req_id`.** No request could ever be correlated, so every call
   (`authorize`, `candles`, `buy`, …) timed out. Fixed with a correlated-reply helper that
   distinguishes ack from stream update, plus undefined-key stripping for wire fidelity.
2. **`closeAll` silently closed nothing.** The kill switch pre-marked every row `closing: true` for
   instant UI feedback, and `closePosition` short-circuited on exactly that flag. Double-sell
   protection now lives in a separate `closingNow` set and the kill switch passes `force`.
3. **Receipts could be recorded twice.** A close arrives both as the `sell` reply and as the settled
   `proposal_open_contract` stream, in either order. Introduced the pure `lib/ledger.ts` merge so the
   outcome is order-independent; the specific close reason now survives Deriv's generic
   "Deriv settlement" text.
4. **`findSwings` was blind to the newest bars.** A strict fractal window hides the last `depth` bars —
   exactly the structure a zone strategy needs. The detector now considers trailing bars as
   provisional swings with capped strength.
5. **Client subscription correlation was fragile.** It matched by mutating a `__expecting` field on the
   request payload; replaced with an explicit `expectReqId` claim before send.
6. **Static file serving returned `index.html` for missing assets**, producing confusing MIME errors.
   Missing paths with an extension now return a real 404; traversal attempts return 403.

## Manual verification performed

- Dev server serves `index.html`; all modules transform without error over HTTP.
- `/api/health` and `/api/config` proxy correctly; policy is exposed to the client without secrets.
- Production host (`node server/index.mjs --serve-dist`) serves `dist/`, the built asset, SPA routes,
  and rejects `../` traversal with 403 and missing assets with 404.
- End-to-end order lifecycle observed over a real WebSocket: authorize → subscribe ticks → candles →
  proposal → buy → live P/L updates → sell → settlement.

## Not verified in this sandbox

- **Visual rendering in a real browser.** No Chromium/Firefox binary is installable here (downloads are
  blocked), so there is no screenshot. The component suite mounts the real components in jsdom, which
  catches render-time crashes but not pixel layout.
- **Live Deriv connectivity.** Outbound access to `ws.derivws.com` is blocked, so the relay's upstream
  path could not be exercised against Deriv itself. It is verified to fail cleanly (Deriv-shaped error
  envelope, no hang). The simulator implements the same protocol shapes used by the client.
