# Spike Hunter — Deriv Synthetic Indices Workstation

A production-grade, full-stack automated trading terminal for **Deriv Boom & Crash synthetic indices**.
It streams live ticks and candles over the Deriv WebSocket API, renders a professional candlestick
chart, manages multi-account environments (Real/Demo), routes orders through a strategy engine, and
ships a complete risk and safety layer.

> **Read this first.** Trading Boom/Crash with real money is genuinely risky. This repository is
> engineering, not investment advice. It defaults to the safest possible configuration: real-money
> trading is **off** in both the browser and the server, and every order passes through stake and
> position caps that the strategy cannot bypass.

---

## Contents

- [What you get](#what-you-get)
- [Quick start](#quick-start)
- [Three transport modes](#three-transport-modes)
- [Connecting a real Deriv account](#connecting-a-real-deriv-account)
- [Strategy 1 — Asymmetric Spike Hunter](#strategy-1--asymmetric-spike-hunter)
- [Architecture](#architecture)
- [Safety model](#safety-model)
- [Trade lifecycle](#trade-lifecycle)
- [Configuration reference](#configuration-reference)
- [Testing](#testing)
- [Adding Strategy 2](#adding-strategy-2)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)

---

## What you get

| Area | Implementation |
| --- | --- |
| **Charting** | TradingView Lightweight Charts v4, tick→candle aggregation client-side, entry/exit markers, live SL/TP/entry price lines |
| **Transport** | Native Deriv WebSocket v3 client: `req_id` correlation, subscription registry that survives reconnects, heartbeat latency, exponential backoff with jitter |
| **Accounts** | PAT authorization, full `account_list`, demo/real badges, live balance subscription, guarded account switching |
| **Execution** | Multipliers (`MULTUP`/`MULTDOWN`) via proposal → buy → `proposal_open_contract` → sell |
| **Strategy engine** | Extensible `ITradingStrategy` interface, `StrategyManager` orchestrator, risk gates at a single choke point |
| **Risk** | Per-trade stake cap, max open positions, daily loss cap, hard trading halt, real-money consent latch, server-side policy relay |
| **UI** | Dense dark terminal: connection/latency header, account switcher, KILL ALL panic button, positions table with per-row close, receipts with slippage + win rate, filterable log console |
| **Verification** | 35 automated tests, including an integration suite that drives the real strategy engine against a live protocol-compatible simulator |

---

## Quick start

```bash
# 1. Install
npm install

# 2. Configure (optional — sensible defaults are built in)
cp .env.example .env.local

# 3. Run the API host + UI together
npm run dev
```

Then open the URL Vite prints (defaults to <http://localhost:5173>).

On first load the app deliberately starts with **no credentials and no data feed**. Choose one of:

- **See it working immediately** → open `Settings` (gear icon) → pick **Simulator**. Refresh. No token
  is needed; type any non-empty string to authorize a synthetic demo account.
- **Connect to Deriv** → open `Settings` → keep **Relay → Deriv** → paste your Personal Access Token →
  **Authorize**.

### Production build

```bash
npm run build      # type-check + bundle → dist/
npm start          # single Node process serving dist/ + /relay + /sim on :8787
```

---

## Four transport modes

All three speak the same Deriv v3 message shapes, so the browser code is identical. Switch with the
Settings dialog, or force one with a query parameter:

| Mode | URL | What it is | Use it for |
| --- | --- | --- | --- |
| `relay` *(default)* | `?transport=relay` or no param | Browser → local Node relay → Deriv. The relay enforces stake caps, position caps and a real-account kill switch **server-side**, and strips tokens from echoes. | Normal operation |
| `simulator` | `?transport=simulator` | A local, protocol-compatible market simulator. Generates Boom/Crash-like ticks (slow bleed + asymmetric spike), candles, proposals, fills, live P/L and settlement. | Demos, UI work, automated tests, CI |
| `direct` | `?transport=direct` | Browser talks to `wss://ws.derivws.com` itself. | Debugging the raw API |

The simulator is **not** a backtester and **not** a price oracle — it exists so the entire application
(including the strategy's risk path) can be exercised without credentials.

---

## Hosted deployment (Vercel)

**Production: <https://deriv-spike-workstation.vercel.app>**

Serverless functions cannot accept a WebSocket upgrade, so the Node relay above cannot run on Vercel.
The hosted build therefore runs a fourth mode, `browser-sim`, which mounts the *same* protocol handler
(`src/lib/simulation.ts`) inside the page behind a WebSocket-shaped object
(`src/services/browserSimulator.ts`). `DerivSocket` receives it through an injectable `socketFactory`,
so the client is transport-agnostic and the relay/direct paths are untouched.

| Mode | URL | What it is |
| --- | --- | --- |
| `browser-sim` | `?transport=browser-sim` | The simulator running in the page. Used automatically when `VITE_SERVERLESS_HOSTING=true`. |

The generator is seeded, so a given seed always produces the same prices — useful when comparing a
screenshot against a bug report. Hosted builds are badged as simulated and the risk gates still
refuse real-money routing, so the public URL is a **demo surface only**. To trade for real, run the
app locally with the relay.

Deploying:

```bash
npm run build:web          # static bundle into dist/
npx vercel --prod          # or connect the repo in the Vercel dashboard
```

`vercel.json` sets the framework, build command and SPA rewrites; `.vercelignore` keeps `server/`,
`scripts/` and `docs/` out of the upload. The one required environment variable is
`VITE_SERVERLESS_HOSTING=true` (production, preview and development).

---

## Connecting a real Deriv account

1. Create a token at <https://app.deriv.com/account/api-token> with the **`trade`** scope enabled
   (`read` is implied). Copy it — Deriv shows it once.
2. In the app, open **Settings → Deriv Personal Access Token**, paste, and choose whether to remember
   it on this device:
   - **Remember off (default)** → stored in `sessionStorage`, cleared when the tab closes.
   - **Remember on** → stored in `localStorage` so the session survives a refresh.
3. Click **Authorize**. The header shows the active account, currency and live balance.
4. The **account switcher** lists every account returned in `authorize.account_list`.

> **Important, and not a limitation of this app:** a Deriv PAT authorizes exactly **one** login id.
> Deriv's `authorize` response returns the other linked accounts in `account_list`, but you cannot
> place trades on them without a token for each. When you select an account you hold no token for,
> the app refuses the switch and says so in the log rather than silently showing one account while
> trading another. To switch to a second account, authorize with that account's token.
> (OAuth redirects, which deliver one token per account, can be wired into
> `DerivSocket.registerToken(accountId, token)`.)

### Enabling real money

Real accounts are locked behind **two independent latches** that must both be open:

1. **Server**: `ENABLE_REAL_TRADING=true` in `.env.local`.
2. **Browser**: the *Allow real-money trading* switch in Settings or Risk Controls.

Browser consent resets on every page load — by design. The server also refuses real-account orders
when `KILL_SWITCH_REAL_ACCOUNTS=true`.

---

## Strategy 1 — Asymmetric Spike Hunter

**The thesis.** Boom indices drift *down* with a slow bleed and then spike *up* violently; Crash
indices do the mirror image. That asymmetry gives a tradeable shape:

- you may only ever trade the spike direction (Boom → `BUY`/`MULTUP`, Crash → `SELL`/`MULTDOWN`);
- you must survive the bleed before the spike arrives;
- you should get out the moment the spike lands, or bail when the bleed exceeds your tolerance.

**Rules as implemented.**

1. **Direction lock.** Enforced in three places: the strategy, `StrategyManager.validateEntry`, and
   `DerivSocket.planFor`. A `SELL` on `BOOM1000` is rejected before a proposal is ever requested.
2. **Zone trigger.** Swings are detected on M15 (falling back to M5) over `zoneLookbackBars`, with
   trailing-edge detection so the newest structure is visible. Swings cluster into support/resistance
   zones requiring at least `minZoneTouches`. When price comes within `zoneBufferPips` of the near
   edge of a valid zone, the setup is **ARMED**.
3. **Hard 15-tick exit.** On every incoming tick, adverse excursion is measured from the entry. At
   `stopLossTicks` the position is closed with a real `sell` call — a market exit on the raw tick
   feed, not a resting order that can be gapped through.
4. **Spike capture.** A single-tick move ≥ `spikeThresholdPips` in the trade's favour logs
   `[SPIKE DETECTED] Net pip gain: +XX.XX`, marks the position, and (with *Close immediately on
   spike* on) closes at market. With it off, the stop moves to breakeven +1 tick and the trade trails
   for `trailCandles` bars.
5. **Breakeven.** Once favourable excursion reaches `breakevenTicks`, the stop is armed at entry +1
   tick. If price returns there, the trade exits flat instead of giving back the move.
6. **Cooldown.** After any exit, the strategy stops arming for `cooldownSeconds` to avoid
   immediately re-entering into the same failed setup.

Every state transition (`WATCHING → ARMED → IN_POSITION → COOLDOWN`) is surfaced live in the strategy
panel with the active zone price and distance in points.

---

## Architecture

```
server/
  index.mjs        HTTP host: /api/health, /api/config, static dist/ in production
  relay.mjs        Policy-enforcing Deriv proxy (stake caps, real-account kill switch)
  simulator.mjs    Protocol-compatible market simulator (ticks, candles, orders, settlement)

src/
  services/derivSocket.ts        WebSocket client: correlation, subscriptions, reconnect, heartbeat
  strategies/StrategyManager.ts  Order routing + risk gate + kill switch + health heartbeats
  strategies/Strategy1_SpikeHunter.ts
  lib/indicators.ts              swings, zones, candle aggregation, ATR, conversions
  lib/ledger.ts                  Idempotent position/receipt reducers (shared by UI + tests)
  store/useWorkstation.ts        Zustand store: wiring, persistence, account + symbol lifecycle
  components/
    Chart.tsx            Lightweight Charts, markers, SL/TP lines
    PositionsPanel.tsx   Open positions, per-row Close, unrealised total
    ReceiptsPanel.tsx    Settled trades, slippage, win rate, CSV export
    ConfigPanel.tsx      Strategy parameters, master toggle, risk controls, manual ticket
    LogsPanel.tsx        Filterable, auto-scrolling terminal
    TopBar.tsx           Status, latency, account switcher, KILL ALL
    SettingsDialog.tsx   Token, transport, real-money consent
```

**Data flow.** `DerivSocket` emits normalised events → the store aggregates ticks into candle series
and updates the ledger (`lib/ledger.ts`) → `StrategyManager.dispatchTick` fans out to enabled
strategies → strategies call back into the manager's execution context → the manager applies risk
gates and routes via the socket → settlement returns as an event and merges into the ledger.

The **ledger is idempotent** because one close arrives twice: once as the reply to our `sell`, and
once as a settled `proposal_open_contract` stream message. Either can arrive first; the merge keeps
the more specific close reason and the authoritative settlement figures, and never duplicates a row.

---

## Safety model

Layered, and deliberately redundant — every layer assumes the one above it might be bypassed:

| Layer | Guarantee |
| --- | --- |
| Strategy | Direction restriction, cooldown, max concurrent trades |
| `StrategyManager` | Stake cap, max open positions, daily loss cap, halt switch, real-money consent, duplicate-entry suppression, per-contract double-sell suppression (`closingNow`) |
| Relay (server) | Stake/price caps, authorized-before-order, real-account enable + kill switches, `trade` scope check, token redaction |
| Deriv | `limit_order` stop-loss/take-profit, stop-out level |

- **KILL ALL** marks every row as closing immediately for instant feedback, then fires every `sell` in
  parallel via `Promise.allSettled`. One failure never blocks the others, and the UI never freezes.
- **Zero unhandled rejections** by construction: every socket listener is wrapped, every strategy
  promise is `.catch`-ed, and the host installs `unhandledRejection`/`uncaughtException` handlers.
- **Token hygiene**: tokens are never logged, never rendered unmasked, and stripped from `echo_req` by
  the relay before reaching the browser or a log line.

---

## Trade lifecycle

```
proposal ──► buy ──► proposal_open_contract (subscribe)
                          │
                          ├─ P/L stream ──► positions ledger (idempotent upsert)
                          │
                          ├─ strategy exit ──► sell ──► receipt (reason, slippage)
                          │
                          └─ Deriv settlement ──► merged receipt (authoritative figures)
```

---

## Configuration reference

### Environment (`.env.example`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Host port for API, relay, simulator and static build |
| `DERIV_WS_URL` | `wss://ws.derivws.com/websockets/v3?app_id=1089` | Upstream endpoint. Register your own `app_id` for higher limits |
| `ENABLE_REAL_TRADING` | `false` | Server-side latch for real-account orders |
| `MAX_STAKE_PER_TRADE` | `5` | Hard cap enforced by the relay **and** the browser |
| `MAX_OPEN_POSITIONS` | `3` | Server + client position cap |
| `KILL_SWITCH_REAL_ACCOUNTS` | `false` | Block every real-account order immediately |
| `ENABLE_SIMULATOR` | `true` | Serve the `/sim` WebSocket |

### Strategy parameters (persisted, validated on rehydrate)

| Parameter | Default | Meaning |
| --- | --- | --- |
| Asset | `BOOM1000` | Boom 1000/500, Crash 1000/500 |
| Stake | `0.50` | Per-trade stake, clamped to the stake cap |
| Stop loss | `15` ticks | Hard market exit distance (1 tick = 0.01) |
| Spike threshold | `15` pts | Single-tick move that counts as a spike |
| Breakeven at | `10` pts | Excursion that arms the breakeven stop |
| Max concurrent | `1` | Strategy-level position limit |
| Zone lookback | `60` bars | M15 structure depth |
| Zone buffer | `8` pts | Arming proximity to a zone edge |
| Cooldown | `45` s | Pause after an exit |
| Take-profit cap | `0` pts | `0` = rely on the spike exit only |
| Close on spike | on | Off = trail for `trailCandles` bars instead |

---

## Testing

```bash
npm run verify:all        # typecheck + protocol + proxy + full test suite
```

Individually:

```bash
npm run typecheck         # strict TypeScript, zero errors
npm run verify:protocol   # 17 raw WebSocket protocol conformance checks
npm run verify:proxy      #   6 dev-proxy checks (HTTP + WS, as the browser uses them)
npm test                  # 62 unit, component and integration tests
```

Current status: **62/62 tests pass**, typecheck clean, production bundle builds.

See [`docs/VERIFICATION.md`](docs/VERIFICATION.md) for the full report — including the six real bugs
this suite caught during development (a kill switch that silently closed nothing, a receipt ledger that
could double-book a settlement, and a swing detector blind to the newest bars among them).

The component suite mounts every dashboard panel in jsdom with realistic store state (accounts,
positions, receipts, logs) — including a per-row close assertion that the button closes *that exact
contract id*. The integration suite drives the **real** `DerivSocket` → `StrategyManager` →
`SpikeHunterStrategy` stack against a live simulator and asserts:

- heartbeat latency is measured and positive;
- authorization exposes the demo account list;
- candles load ordered for M1/M5/M15 and ticks aggregate into the live M1 bar;
- a `SELL` on Boom is **rejected** before any proposal;
- orders above the stake cap and orders while halted are **rejected**;
- a real order is placed, streams live P/L, closes, and books exactly one receipt with slippage;
- the kill switch liquidates multiple positions in parallel with zero failures;
- real-account orders are refused without explicit consent.

Start the host first in another terminal: `npm run dev:api`.

> No headless browser is installable in the build sandbox, so there is no screenshot-based check of
> pixel layout. The React layer is verified by mounting the real components in jsdom, and the state
> machine, order routing and ledger logic — the parts that can lose money — are covered by the
> integration suite against a live socket.

---

## Adding Strategy 2

No changes to the UI or transport are required:

```ts
// src/strategies/Strategy2_MyIdea.ts
import type { ITradingStrategy, MarketState, StrategyStatus } from '@/types/strategy';

export class MyStrategy implements ITradingStrategy {
  readonly id = 'strategy-2';
  readonly name = 'My Idea';
  readonly description = '…';
  enabled = false;

  async onTick(tick, market: MarketState) {}
  async onCandle(candle, timeframe) {}
  async onHeartbeat() {}
  async executeEntry(params) { /* delegate to the manager context */ }
  async manageOpenTrades() {}
  getStatus(): StrategyStatus { /* … */ }
  reset() {}
}
```

Then register it in `src/store/useWorkstation.ts`:

```ts
manager.register(new MyStrategy(manager.createContext()));
```

The `ConfigPanel` already renders a locked **Strategy 2** slot; replace that placeholder with a
parameter form for your strategy.

---

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| *“Authorize a Deriv account before arming the strategy”* | The strategy will not arm without an authorized session — that is intentional. |
| *“Real-account trading is not enabled for this session”* | Both latches must be open: `ENABLE_REAL_TRADING=true` **and** the in-app switch. |
| *“No token for this account…”* | Deriv PATs are per-account. Authorize with the token for the account you want to trade. |
| Account switch said *close all positions first* | Deliberate: positions belong to the account they were opened on. |
| Chart is empty on first load | Select **Simulator** in Settings, or authorize — no feed is subscribed until one is chosen. |
| `RelayPolicyViolation` in the log | The server rejected the order; the message states which cap was hit. |
| *“Trading is suspended due to missing market data”* | A Deriv-side condition on some endpoints; retry, or use a different `DERIV_WS_URL` host. |

---

## Known limitations

- **PAT scope.** One token authorizes one account; multi-account *trading* needs one token per
  account (OAuth gives you this naturally). The account switcher refuses rather than misleads.
- **Multipliers only.** Execution uses `MULTUP`/`MULTDOWN`. Rise/Fall (`CALL`/`PUT`) is modelled in
  the types but not wired into the strategy.
- **No server-side persistence.** Positions and receipts live in the browser session; the receipt
  table exports to CSV. A restart intentionally starts a clean ledger.
- **Simulator fidelity.** Spike timing/magnitude is statistical, not Deriv's actual algorithm.
- **Bundle size.** ~560 kB (175 kB gzipped). Fine for a desktop terminal; code-split the chart if you
  embed it in a larger app.

---

## License

MIT — provided as-is, with no warranty of fitness for trading.
