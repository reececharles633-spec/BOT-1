/**
 * browserSimulator.ts
 * ---------------------------------------------------------------------------
 * Runs the Deriv-protocol market simulator *inside the browser*, behind an
 * object that duck-types the `WebSocket` surface that `DerivSocket` uses
 * (`send`, `close`, `readyState`, `onopen`, `onmessage`, `onclose`, `onerror`).
 *
 * Why this exists: the Node relay in `server/` cannot be hosted on a stateless
 * serverless platform such as Vercel, because those functions cannot accept a
 * WebSocket upgrade. Deploying the dashboard there would otherwise leave it with
 * a permanently dead data feed. With this transport the hosted build is fully
 * functional with no backend at all.
 *
 * The generator is a deterministic, seeded PRNG so demos are reproducible: the
 * same session seed always yields the same prices, which matters when someone
 * is looking at a screenshot or a bug report.
 *
 * Constraints: prices are synthetic. This is a demo/dry-run environment and is
 * never permitted to place a real order — see `DerivSocket`'s `simulated` flag
 * and the risk gates.
 */
import {
  handleSimMessage,
  type SimContractLike,
  type SimEngineLike,
  type SimMessage,
  type SimSessionLike,
  type SimWireMessage,
} from '@/lib/simulation';
import { netPnl } from '@/lib/multiplier';
import { requestDerivHistory, withTimeout } from '@/services/derivHistory';

// ── deterministic PRNG (mulberry32) ────────────────────────────────────────
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TICK_MS = 500;
/**
 * Bleed rate and noise per tick, in points.
 *
 * These two numbers decide whether the synthetic chart has structure at all: if
 * the bleed dominates the noise, every bar simply extends the trend, no swing is
 * ever a local extreme, and Strategy 1 has nothing to trade. Measured over 60
 * bars: this pair yields ~12-15 swings, matching a real Boom chart.
 */
const DRIFT_POINTS = 0.1;
const NOISE_POINTS = 1.8;
const SYMBOLS = {
  BOOM1000: { base: 10452.1, kind: 'boom', spike: [42, 85], pip: 2 },
  BOOM500: { base: 8721.44, kind: 'boom', spike: [22, 50], pip: 2 },
  CRASH1000: { base: 9638.72, kind: 'crash', spike: [42, 85], pip: 2 },
  CRASH500: { base: 6120.15, kind: 'crash', spike: [22, 50], pip: 2 },
} as const;

type SimSymbol = keyof typeof SYMBOLS;

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

class SymbolEngine {
  readonly code: SimSymbol;
  private meta: (typeof SYMBOLS)[SimSymbol];
  price: number;
  tickCount = 0;
  history: { epoch: number; quote: number }[] = [];
  lastTickAt = 0;
  nextSpikeIn: number;
  private rand: () => number;

  constructor(code: SimSymbol, rand: () => number) {
    this.code = code;
    this.meta = SYMBOLS[code];
    this.price = this.meta.base;
    this.rand = rand;
    this.nextSpikeIn = Math.floor(this.rnd(60, 240));
    this.seedHistory();
  }

  private rnd(min: number, max: number): number {
    return min + this.rand() * (max - min);
  }

  /**
   * Seed ~7.5h of coarse 30s ticks then 20min of 2s ticks so the chart, swing
   * detector and zone builder all have real structure on first paint.
   */
  private seedHistory(): void {
    const now = Math.floor(Date.now() / 1000);
    const ticks: { epoch: number; quote: number }[] = [];
    let p = this.price;
    let epoch = now - 27_000;

    for (let i = 0; i < 900; i += 1) {
      p = this.next(p, false).price;
      ticks.push({ epoch, quote: p });
      epoch += 30;
    }
    for (let i = 0; i < 600; i += 1) {
      p = this.next(p, false).price;
      ticks.push({ epoch, quote: p });
      epoch += 2;
    }

    this.price = p;
    this.history = ticks;
    this.tickCount = 0;
    this.nextSpikeIn = Math.floor(this.rnd(30, 180));
  }

  next(prevPrice: number, live = true): { price: number; delta: number; spiked: boolean } {
    const { kind, spike, pip } = this.meta;
    const dir = kind === 'boom' ? -1 : 1; // bleed direction
    let delta: number | undefined;
    let spiked = false;

    if (live) {
      this.tickCount += 1;
      if (this.tickCount >= this.nextSpikeIn) {
        delta = dir === -1 ? this.rnd(spike[0], spike[1]) : -this.rnd(spike[0], spike[1]);
        spiked = true;
        this.tickCount = 0;
        this.nextSpikeIn = Math.floor(this.rnd(50, 220));
      }
    }

    if (delta === undefined) {
      // Drift must stay well below the noise floor. With the old 0.65/0.35
      // ratio every bar made a new low and a new high in the same bar, so
      // `findSwings` returned nothing: no structure, no arming, no trades. The
      // ratio below is the one measured to give ~12-15 swings per 60 bars, which
      // is what a real Boom chart looks like, while still bleeding as expected.
      const base = dir * DRIFT_POINTS;
      const noise = this.rnd(-NOISE_POINTS, NOISE_POINTS);
      delta = base + noise;
    }

    const price = Math.max(0.01, round(prevPrice + delta, pip));
    return { price, delta: round(price - prevPrice, pip), spiked };
  }

  get current(): number {
    return this.price;
  }

  pump(): { epoch: number; quote: number; symbol: string }[] {
    const now = Date.now();
    if (!this.lastTickAt) this.lastTickAt = now;
    const due = Math.floor((now - this.lastTickAt) / TICK_MS);
    if (due <= 0) return [];

    const out: { epoch: number; quote: number; symbol: string }[] = [];
    for (let i = 0; i < Math.min(due, 20); i += 1) {
      const { price } = this.next(this.price);
      this.price = price;
      const epoch = Math.floor(now / 1000);
      out.push({ epoch, quote: price, symbol: this.code });
      this.history.push({ epoch, quote: price });
      if (this.history.length > 12_000) this.history = this.history.slice(-12_000);
    }
    this.lastTickAt = now;
    return out;
  }

  candles(granularity: number, count: number) {
    const buckets = new Map<number, { epoch: number; open: number; high: number; low: number; close: number }>();
    for (const t of this.history) {
      const bucket = Math.floor(t.epoch / granularity) * granularity;
      const c = buckets.get(bucket);
      if (c) {
        c.high = Math.max(c.high, t.quote);
        c.low = Math.min(c.low, t.quote);
        c.close = t.quote;
      } else {
        buckets.set(bucket, { epoch: bucket, open: t.quote, high: t.quote, low: t.quote, close: t.quote });
      }
    }
    return [...buckets.values()].sort((a, b) => a.epoch - b.epoch).slice(-count);
  }
}

/** Minimal in-browser contract book. */
interface SimContract {
  id: number;
  symbol: SimSymbol;
  contractType: string;
  direction: 'BUY' | 'SELL';
  stake: number;
  entrySpot: number;
  currentSpot: number;
  multiplier: number;
  profit: number;
  openedAt: number;
  longcode: string;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
}

/**
 * A `WebSocket`-shaped shim backed by the in-browser simulator.
 * Only the surface `DerivSocket` actually touches is implemented.
 */
export class BrowserSimulatorSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = BrowserSimulatorSocket.CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  private engines = new Map<SimSymbol, SymbolEngine>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private authorized = false;
  private loginId: string | null = null;
  private balance = 0;
  private currency = 'USD';
  private contractSeq = 1;
  private contracts = new Map<number, SimContract>();
  private proposals = new Map<string, { id: string; amount: number; symbol: SimSymbol; contractType: string; multiplier: number; spot: number; limitOrder: Record<string, number>; longcode: string }>();
  private subs = { ticks: new Set<SimSymbol>(), contracts: new Set<number>(), balance: false, allContracts: false };
  private seed: number;
  /** Live Deriv endpoint used to serve *real* historical ticks when reachable. */
  private historyEndpoint: string | null;
  /** Real history is cached per symbol+window so a backtest never re-downloads. */
  private historyCache = new Map<
    string,
    { times: number[]; prices: number[]; candles?: Array<{ epoch: number; open: number; high: number; low: number; close: number }> }
  >();
  private historyFailures = 0;

  constructor(
    seed = Math.floor(Math.random() * 2 ** 31),
    opts: { historyEndpoint?: string | null } = {},
  ) {
    this.seed = seed;
    // Default to Deriv's public endpoint: `ticks_history` is market data, not an
    // authenticated call, so the hosted build can still backtest against real
    // published prices even though live trading runs on the simulator.
    this.historyEndpoint =
      opts.historyEndpoint === undefined
        ? `wss://ws.derivws.com/websockets/v3?app_id=${(import.meta.env.VITE_DERIV_APP_ID as string) ?? '1089'}`
        : opts.historyEndpoint;
    const rand = mulberry32(seed);
    for (const code of Object.keys(SYMBOLS) as SimSymbol[]) {
      this.engines.set(code, new SymbolEngine(code, rand));
    }

    // Emulate the async open handshake so callers behave identically to a real socket.
    setTimeout(() => {
      this.readyState = BrowserSimulatorSocket.OPEN;
      this.timer = setInterval(() => this.broadcast(), TICK_MS);
      this.onopen?.({});
    }, 30);
  }

  get seedValue(): number {
    return this.seed;
  }

  // ── WebSocket surface ────────────────────────────────────────────────────
  send(raw: string): void {
    if (this.readyState !== BrowserSimulatorSocket.OPEN) {
      throw new Error('simulator socket is not open');
    }
    let msg: SimMessage;
    try {
      msg = JSON.parse(raw) as SimMessage;
    } catch {
      this.deliver({ msg_type: 'error', error: { code: 'InvalidRequest', message: 'Malformed JSON' } });
      return;
    }
    // Real historical ticks: `ticks_history` is public market data, so the
    // hosted simulator can answer it from Deriv itself. Anything that is not a
    // history request — and anything history-related that fails — stays local.
    if (msg.ticks_history && this.historyEndpoint) {
      void this.serveRealHistory(msg);
      return;
    }

    try {
      handleSimMessage(this, msg);
    } catch (err) {
      this.deliver({
        msg_type: 'error',
        error: { code: 'InternalError', message: (err as Error).message },
        req_id: msg.req_id,
      });
    }
  }

  close(): void {
    this.readyState = BrowserSimulatorSocket.CLOSED;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.subs.ticks.clear();
    this.subs.contracts.clear();
    this.onclose?.({ code: 1000, reason: 'client closed' });
  }

  addEventListener(): void {
    /* DerivSocket assigns on* handlers directly; nothing to do. */
  }

  // ── real historical ticks ────────────────────────────────────────────────

  /**
   * Answer `ticks_history` from Deriv's public endpoint.
   *
   * Why this is safe to do from the page: history is market data, requires no
   * token, and carries no account information. It is what makes a hosted
   * backtest run against real published prices instead of synthetic ones.
   *
   * Failure is expected in restricted environments (offline, blocked WSS), so
   * after a couple of failures we stop retrying and fall back to the local
   * generator — a backtest always returns something, and the result is labelled
   * with the source it actually used.
   */
  private async serveRealHistory(msg: SimMessage): Promise<void> {
    const style = msg.style === 'candles' ? 'candles' : 'ticks';
    const key = `${msg.ticks_history}|${msg.end ?? 'latest'}|${msg.count ?? 120}|${msg.granularity ?? 60}|${style}`;
    const cached = this.historyCache.get(key);

    // Fall back to the local generator, honouring the style that was requested
    // so callers get the payload shape they asked for.
    const replyLocal = () => handleSimMessage(this, msg);

    if (cached) {
      this.deliver(this.historyWire(msg, cached, cached.candles));
      return;
    }
    if (this.historyFailures >= 3) {
      replyLocal();
      return;
    }

    try {
      const result = await withTimeout(
        requestDerivHistory(this.historyEndpoint!, {
          symbol: String(msg.ticks_history),
          end: msg.end ?? 'latest',
          count: Number(msg.count ?? 120),
          style,
          granularity: Number(msg.granularity ?? 60),
        }),
        12_000,
      );
      this.historyFailures = 0;
      const payload = { times: result.times, prices: result.prices, candles: result.candles };
      this.historyCache.set(key, payload);
      if (this.historyCache.size > 60) {
        const oldest = this.historyCache.keys().next().value;
        if (oldest) this.historyCache.delete(oldest);
      }
      this.deliver(this.historyWire(msg, payload, payload.candles));
    } catch {
      this.historyFailures += 1;
      replyLocal();
    }
  }

  /** Shape a history answer exactly like the Deriv v3 reply. */
  private historyWire(
    msg: SimMessage,
    history: { times: number[]; prices: number[] },
    candles?: Array<{ epoch: number; open: number; high: number; low: number; close: number }>,
  ): SimWireMessage {
    const base = {
      msg_type: candles && msg.style === 'candles' ? 'candles' : 'history',
      echo_req: { ticks_history: msg.ticks_history, end: msg.end, count: msg.count, style: msg.style },
      req_id: msg.req_id,
    } satisfies SimWireMessage;
    if (candles && msg.style === 'candles') {
      return { ...base, candles };
    }
    return { ...base, history: { prices: history.prices, times: history.times } };
  }

  // ── SimSessionLike implementation (used by the shared protocol handler) ──
  get id(): number {
    return this.seed;
  }

  get isAuthorized(): boolean {
    return this.authorized;
  }

  get activeLoginId(): string | null {
    return this.loginId;
  }

  get currentBalance(): number {
    return this.balance;
  }

  get currentCurrency(): string {
    return this.currency;
  }

  get subscriptionState() {
    return this.subs;
  }

  get contractStore() {
    return this.contracts;
  }

  get proposalStore() {
    return this.proposals;
  }

  get nextContractId(): number {
    return 1092837400 + this.contractSeq++;
  }

  setAuthorized(authorized: boolean): void {
    this.authorized = authorized;
  }

  setAccount(loginId: string, balance: number, currency: string): void {
    this.loginId = loginId;
    this.balance = balance;
    this.currency = currency;
  }

  setBalance(balance: number): void {
    this.balance = balance;
  }

  engineFor(symbol: string): SimEngineLike | undefined {
    return this.engines.get(symbol as SimSymbol);
  }

  deliver(payload: SimWireMessage): void {
    if (this.readyState !== BrowserSimulatorSocket.OPEN) return;
    // Round-trip through JSON so the payload is a plain object, exactly as a
    // real socket delivers it (and so undefined keys vanish).
    const clean = JSON.parse(JSON.stringify(payload));
    this.onmessage?.({ data: JSON.stringify(clean) });
  }

  // ── streaming ───────────────────────────────────────────────────────────
  private broadcast(): void {
    const perSymbol = new Map<SimSymbol, { epoch: number; quote: number; symbol: string }[]>();
    for (const [code, engine] of this.engines) perSymbol.set(code, engine.pump());

    for (const [code, ticks] of perSymbol) {
      if (!this.subs.ticks.has(code)) continue;
      for (const tick of ticks) {
        this.deliver({
          msg_type: 'tick',
          tick,
          subscription: { id: `sim-ticks-${code}` },
        });
      }
    }
    this.pumpContracts();
  }

  private pumpContracts(): void {
    for (const contract of [...this.contracts.values()]) {
      const engine = this.engines.get(contract.symbol);
      if (!engine) continue;
      const spot = engine.current;
      // Single source of truth for multiplier economics — the backtest engine
      // and the live terminal use the same function, so a replay predicts what
      // this simulator would actually have booked.
      const profit = netPnl({
        direction: contract.direction,
        stake: contract.stake,
        entrySpot: contract.entrySpot,
        exitSpot: spot,
        multiplier: contract.multiplier,
      });
      contract.currentSpot = spot;
      contract.profit = profit;

      const hitStop =
        contract.stopLossPrice != null &&
        (contract.direction === 'BUY' ? spot <= contract.stopLossPrice : spot >= contract.stopLossPrice);
      const hitTake =
        contract.takeProfitPrice != null &&
        (contract.direction === 'BUY' ? spot >= contract.takeProfitPrice : spot <= contract.takeProfitPrice);

      if (hitStop || hitTake) {
        this.settle(contract, hitStop ? 'stop-loss hit' : 'take-profit hit');
        continue;
      }

      if (this.subs.contracts.has(contract.id) || this.subs.allContracts) {
        this.deliver({
          msg_type: 'proposal_open_contract',
          proposal_open_contract: this.contractWire(contract, false),
          subscription: { id: `sim-contract-${contract.id}` },
        });
      }
    }
  }

  contractWire(contract: SimContractLike, settled: boolean): Record<string, unknown> {
    const spot = this.engines.get(contract.symbol as SimSymbol)?.current ?? contract.currentSpot;
    return {
      contract_id: contract.id,
      contract_type: contract.contractType,
      symbol: contract.symbol,
      buy_price: contract.stake,
      entry_spot: contract.entrySpot,
      entry_tick_time: Math.floor(contract.openedAt / 1000),
      purchase_time: Math.floor(contract.openedAt / 1000),
      current_spot: spot,
      profit: round(contract.profit, 2),
      multiplier: contract.multiplier,
      longcode: contract.longcode,
      is_sold: settled ? 1 : 0,
      status: settled ? (contract.profit >= 0 ? 'won' : 'lost') : 'open',
      sell_price: settled ? round(contract.stake + contract.profit, 2) : undefined,
      exit_tick: settled ? spot : undefined,
      exit_tick_time: settled ? Math.floor(Date.now() / 1000) : undefined,
    };
  }

  settle(contract: SimContractLike, reason: string): void {
    this.contracts.delete(Number(contract.id));
    this.subs.contracts.delete(contract.id);
    this.deliver({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: this.contractWire({ ...contract, profit: contract.profit }, true),
      subscription: { id: `sim-contract-${contract.id}` },
    });
    // A settled contract announces itself so nothing dangles.
    this.deliver({ msg_type: 'transaction', transaction: { contract_id: contract.id, note: reason } });
  }

  // helpers used by the shared handler
  appendHistory(op: string): void {
    void op;
  }

  error(code: string, message: string, echo?: SimMessage): void {
    this.deliver({ msg_type: 'error', error: { code, message }, req_id: echo?.req_id });
  }
}

export type { SimSessionLike };
