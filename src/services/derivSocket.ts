/**
 * derivSocket.ts
 * ---------------------------------------------------------------------------
 * A small, dependency-free Deriv WebSocket v3 client.
 *
 * Responsibilities
 *  - connection lifecycle with exponential backoff + jitter
 *  - request/response correlation via `req_id`
 *  - subscription registry that survives reconnects
 *  - latency measurement (heartbeat)
 *  - normalised domain events (ticks, candles, positions, balance, receipts)
 *
 * The same class is used whether the socket points at Deriv directly, at the
 * local relay (server/relay), or at the bundled simulator — because the
 * simulator speaks the Deriv v3 protocol shape.
 */
import type {
  Candle,
  SymbolCode,
  Tick,
  Timeframe,
} from '@/types/market';
import { INSTRUMENTS } from '@/types/market';
import type {
  AuthorizedSession,
  ClosedTrade,
  ConnectionStatus,
  ContractPlan,
  ContractType,
  DerivAccount,
  EntryParams,
  OpenPosition,
  Proposal,
  TransportMode,
  TradeDirection,
  TradeOutcome,
} from '@/types/trading';
import { pointsToPrice, priceDeltaToPoints, roundTo, toNumber } from '@/lib/indicators';

export type DerivEventMap = {
  status: { status: ConnectionStatus; transport: TransportMode; latencyMs: number | null; attempt: number };
  latency: { ms: number };
  auth: AuthorizedSession;
  logout: Record<string, never>;
  accountSwitch: { accountId: string; authorized: boolean; reason?: string };
  tick: Tick;
  candles: { symbol: SymbolCode; granularity: Timeframe; candles: Candle[] };
  candle: { symbol: SymbolCode; granularity: Timeframe; candle: Candle };
  balance: { balance: number; currency: string; accountId: string };
  position: OpenPosition;
  positionRemoved: { contractId: string };
  closed: ClosedTrade;
  raw: unknown;
  error: { code?: string; message: string; fatal: boolean };
  notice: { message: string };
};

type Handler<T> = (payload: T) => void;

/** Minimal typed emitter. */
class Emitter<Events extends Record<string, unknown>> {
  private handlers = new Map<keyof Events, Set<Handler<never>>>();

  on<K extends keyof Events>(event: K, handler: Handler<Events[K]>): () => void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler as Handler<never>);
    return () => this.handlers.get(event)?.delete(handler as Handler<never>);
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as Handler<Events[K]>)(payload);
      } catch (err) {
        // A listener must never break the socket loop.
        console.error(`[derivSocket] listener for "${String(event)}" threw`, err);
      }
    }
  }

  clear(): void {
    this.handlers.clear();
  }
}

interface PendingRequest {
  resolve: (value: DerivResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  label: string;
}

interface ActiveSubscription {
  /** Subscription id handed back by Deriv. */
  id?: string;
  /** The request payload, replayed verbatim after a reconnect. */
  request: Record<string, unknown>;
  /** Handler invoked for every streamed message of this subscription. */
  handler: (msg: DerivResponse) => void;
  key: string;
  /** req_id used for the in-flight subscribe call, so the ack can be matched. */
  expectReqId?: number;
}

export interface DerivResponse {
  msg_type?: string;
  req_id?: number;
  error?: { code?: string; message?: string };
  echo_req?: Record<string, unknown>;
  subscription?: { id: string };
  [key: string]: unknown;
}

/** The subset of the WebSocket API `DerivSocket` relies on. */
export interface SocketLike {
  readyState: number;
  // Loosely typed on purpose: this must accept both the DOM `WebSocket` and the
  // in-browser simulator shim, which never receive the same event objects.
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: any) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: any) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface DerivSocketConfig {
  /** wss URL of the Deriv endpoint (direct mode) or the relay endpoint. */
  url: string;
  mode: TransportMode;
  appId?: string;
  /**
   * Supply the transport. Defaults to the platform `WebSocket`. Used to inject
   * the in-browser simulator on hosts that cannot serve a WebSocket server.
   */
  socketFactory?: () => SocketLike;
  /** Milliseconds before a request is considered lost. */
  requestTimeoutMs?: number;
  /** How long a queued request waits for the socket to finish connecting. */
  connectTimeoutMs?: number;
  /** Max reconnect attempts before giving up (0 = infinite). */
  maxReconnectAttempts?: number;
}

const BASE_RECONNECT_MS = 800;
const MAX_RECONNECT_MS = 20_000;
const HEARTBEAT_MS = 15_000;

/** Deriv reports pips in these units; we treat 1 point == 0.01 for synthetics. */
const CONTRACT_TYPES: Record<TradeDirection, ContractType> = {
  BUY: 'MULTUP',
  SELL: 'MULTDOWN',
};

export class DerivSocket {
  readonly events = new Emitter<DerivEventMap>();

  private ws: SocketLike | null = null;
  /**
   * Callers that asked to send while the socket was still CONNECTING.
   * Resolving these on `onopen` instead of rejecting them removes a real race:
   * the UI mounts and subscribes on first paint, which is usually a few
   * milliseconds before the handshake completes.
   */
  private openWaiters: (() => void)[] = [];
  private config: DerivSocketConfig;
  private reqId = 1;
  private pending = new Map<number, PendingRequest>();
  private subscriptions = new Map<string, ActiveSubscription>();
  private subscriptionByServerId = new Map<string, string>();

  private status: ConnectionStatus = 'idle';
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatSentAt = 0;
  private latencyMs: number | null = null;
  private manualClose = false;

  /** Token cache keyed by account id, populated from authorize responses. */
  private tokens = new Map<string, string>();
  private authorizedAccount: string | null = null;
  private authorizedSession: AuthorizedSession | null = null;

  /** Rolling tick buffer per symbol so the chart can be seeded instantly. */
  private lastTickBySymbol = new Map<SymbolCode, Tick>();

  constructor(config: DerivSocketConfig) {
    this.config = config;
  }

  // ───────────────────────────────────────────────────────────── lifecycle ──

  get connectionStatus(): ConnectionStatus {
    return this.status;
  }

  get currentLatency(): number | null {
    return this.latencyMs;
  }

  get session(): AuthorizedSession | null {
    return this.authorizedSession;
  }

  get activeAccountId(): string | null {
    return this.authorizedAccount;
  }

  get transport(): TransportMode {
    return this.config.mode;
  }

  /**
   * True whenever fills are synthetic. Used to badge positions and receipts so
   * an operator can never mistake a simulated fill for a real one.
   */
  get isSimulatedTransport(): boolean {
    return this.config.mode === 'simulator' || this.config.mode === 'browser-sim';
  }

  get lastTick(): Tick | null {
    return this.lastTickBySymbol.get(this.lastSymbol) ?? null;
  }

  private lastSymbol: SymbolCode = 'BOOM1000';

  connect(): void {
    if (this.ws && (this.ws.readyState === 1 || this.ws.readyState === 0)) {
      return;
    }
    this.manualClose = false;
    this.setStatus('connecting');

    let socket: SocketLike;
    try {
      socket = this.config.socketFactory ? this.config.socketFactory() : (new WebSocket(this.config.url) as unknown as SocketLike);
    } catch (err) {
      this.emitError(`Unable to open socket: ${(err as Error).message}`, false);
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.setStatus('connected');
      this.flushOpenWaiters();
      this.startHeartbeat();
      this.replaySubscriptions();
      if (this.authorizedSession) {
        // Re-authorize after a reconnect so order routing keeps working.
        const token = this.authorizedAccount ? this.tokens.get(this.authorizedAccount) : undefined;
        if (token) void this.authorize(token).catch(() => undefined);
      }
    };

    socket.onmessage = (event) => {
      let msg: DerivResponse;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '{}') as DerivResponse;
      } catch {
        return;
      }
      this.handleMessage(msg);
    };

    socket.onerror = () => {
      // Browsers give no detail here; onclose always follows.
      this.emitError('WebSocket transport error', false);
    };

    socket.onclose = (event) => {
      this.stopHeartbeat();
      this.ws = null;
      this.flushOpenWaiters();
      this.rejectAllPending('Connection closed');
      if (this.manualClose) {
        this.setStatus('disconnected');
        return;
      }
      this.emitError(`Socket closed (code ${event.code})${event.reason ? `: ${event.reason}` : ''}`, false);
      this.scheduleReconnect();
    };
  }

  disconnect(): void {
    this.manualClose = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close(1000, 'client shutdown');
    this.ws = null;
    this.setStatus('disconnected');
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    this.events.emit('status', {
      status,
      transport: this.config.mode,
      latencyMs: this.latencyMs,
      attempt: this.attempt,
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const max = this.config.maxReconnectAttempts ?? 0;
    if (max > 0 && this.attempt >= max) {
      this.setStatus('disconnected');
      this.emitError(`Reconnect abandoned after ${this.attempt} attempts`, true);
      return;
    }
    this.attempt += 1;
    this.setStatus('reconnecting');
    const exp = Math.min(BASE_RECONNECT_MS * 2 ** (this.attempt - 1), MAX_RECONNECT_MS);
    const jitter = Math.random() * exp * 0.3;
    const delay = Math.round(exp + jitter);
    this.events.emit('notice', { message: `Reconnecting in ${delay}ms (attempt ${this.attempt})` });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      this.heartbeatSentAt = performance.now();
      // `ping` is a public call and returns `pong`; we time the round trip.
      this.sendRaw({ ping: 1 });
    }, HEARTBEAT_MS);
    // Fire one immediately so the UI shows latency right away.
    this.heartbeatSentAt = performance.now();
    this.sendRaw({ ping: 1 });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private emitError(message: string, fatal: boolean, code?: string): void {
    this.events.emit('error', { message, fatal, code });
  }

  // ────────────────────────────────────────────────────────────── messaging ──

  /**
   * Resolve once the socket is OPEN. Rejects after `connectTimeoutMs` so a
   * dead transport still surfaces an error instead of hanging forever.
   */
  private whenOpen(label: string): Promise<void> {
    if (this.ws && this.ws.readyState === 1) return Promise.resolve();
    const timeout = this.config.connectTimeoutMs ?? 10_000;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.openWaiters = this.openWaiters.filter((w) => w !== waiter);
        reject(new Error(`${label}: socket not connected`));
      }, timeout);
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      this.openWaiters.push(waiter);
    });
  }

  private flushOpenWaiters(): void {
    const waiters = this.openWaiters;
    this.openWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error('WebSocket is not connected');
    }
    this.ws.send(JSON.stringify(payload));
  }

  /** Send a request and await the correlated response. */
  request(payload: Record<string, unknown>, label = 'request'): Promise<DerivResponse> {
    return this.sendWithId(undefined, payload, label);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${pending.label}: ${reason}`));
      this.pending.delete(id);
    }
  }

  private handleMessage(msg: DerivResponse): void {
    this.events.emit('raw', msg);

    // Heartbeat responses.
    if (msg.msg_type === 'ping' || msg.msg_type === 'pong') {
      if (this.heartbeatSentAt) {
        const ms = Math.max(1, Math.round(performance.now() - this.heartbeatSentAt));
        this.latencyMs = ms;
        this.events.emit('latency', { ms });
      }
      return;
    }

    // A message carrying req_id is a reply to a specific request.
    if (typeof msg.req_id === 'number') {
      // Bind any subscription id to the registry entry that asked for it.
      if (msg.subscription?.id) {
        const owner = [...this.subscriptions.values()].find((sub) => sub.expectReqId === msg.req_id);
        if (owner) {
          owner.id = msg.subscription.id;
          this.subscriptionByServerId.set(msg.subscription.id, owner.key);
        }
      }

      const pending = this.pending.get(msg.req_id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(msg.req_id);
        if (msg.error) {
          pending.reject(new Error(`${pending.label}: ${msg.error.message ?? msg.error.code ?? 'unknown error'}`));
          this.emitError(`${pending.label}: ${msg.error.message ?? 'unknown error'}`, false, msg.error.code);
        } else {
          pending.resolve(msg);
        }
      }
      return;
    }

    // Uncorrelated stream update — route by subscription id.
    const subId = msg.subscription?.id;
    if (subId) {
      const key = this.subscriptionByServerId.get(subId);
      if (key) {
        const sub = this.subscriptions.get(key);
        sub?.handler(msg);
        return;
      }
    }
    this.dispatchUncorrelated(msg);
  }

  /** Some streams (buy, sell) arrive without a subscription. */
  private dispatchUncorrelated(msg: DerivResponse): void {
    switch (msg.msg_type) {
      case 'proposal_open_contract':
        this.handleOpenContract(msg);
        break;
      case 'balance':
        this.handleBalance(msg);
        break;
      case 'transaction':
        break;
      default:
        break;
    }
  }

  // ───────────────────────────────────────────────────────── subscription ──

  /**
   * Register a stream. `handler` receives every message for the subscription.
   * The request is replayed automatically after a reconnect.
   */
  private subscribe(
    key: string,
    request: Record<string, unknown>,
    handler: (msg: DerivResponse) => void,
  ): void {
    this.unsubscribe(key);
    const entry: ActiveSubscription = { request, handler, key };
    this.subscriptions.set(key, entry);
    void this.startSubscription(key);
  }

  private async startSubscription(key: string): Promise<void> {
    const sub = this.subscriptions.get(key);
    if (!sub) return;
    // Claim the req_id before sending so a streaming ack can be matched to us.
    const reqId = this.reqId++;
    sub.expectReqId = reqId;
    try {
      const res = await this.sendWithId(reqId, sub.request, `subscribe:${key}`);
      if (res.subscription?.id) {
        sub.id = res.subscription.id;
        this.subscriptionByServerId.set(res.subscription.id, key);
      }
    } catch (err) {
      this.emitError((err as Error).message, false);
    }
  }

  /** Like request(), but with a caller-supplied req_id. */
  private async sendWithId(
    reqId: number | undefined,
    payload: Record<string, unknown>,
    label: string,
  ): Promise<DerivResponse> {
    await this.whenOpen(label);
    const id = reqId ?? this.reqId++;
    const socket = this.ws;
    if (!socket || socket.readyState !== 1) throw new Error(`${label}: socket not connected`);
    return new Promise<DerivResponse>((resolve, reject) => {
      const timeout = this.config.requestTimeoutMs ?? 20_000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${label}: timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, label });
      try {
        socket.send(JSON.stringify({ ...payload, req_id: id }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  private replaySubscriptions(): void {
    this.subscriptionByServerId.clear();
    for (const [key, sub] of this.subscriptions) {
      sub.id = undefined;
      void this.startSubscription(key);
    }
  }

  unsubscribe(key: string): void {
    const sub = this.subscriptions.get(key);
    if (!sub) return;
    this.subscriptions.delete(key);
    if (sub.id) {
      this.subscriptionByServerId.delete(sub.id);
      // Best-effort forget; ignore failures (socket may already be gone).
      try {
        if (this.ws?.readyState === 1) {
          void this.request({ forget: sub.id }, `forget:${key}`).catch(() => undefined);
        }
      } catch {
        /* noop */
      }
    }
  }

  // ───────────────────────────────────────────────────────────── authorize ──

  async authorize(token: string): Promise<AuthorizedSession> {
    const res = await this.request({ authorize: token }, 'authorize');
    const body = res.authorize as {
      loginid?: string;
      currency?: string;
      balance?: number;
      is_virtual?: number;
      email?: string;
      fullname?: string;
      scopes?: string[];
      account_list?: Array<{
        loginid?: string;
        currency?: string;
        is_virtual?: number;
        is_disabled?: number;
        account_type?: string;
        account_category?: string;
      }>;
    } | undefined;

    if (!body?.loginid) throw new Error('authorize: malformed response');

    const accounts: DerivAccount[] = (body.account_list ?? [])
      .filter((a) => Boolean(a.loginid))
      .map((a) => ({
        accountId: a.loginid!,
        type: a.is_virtual === 1 ? 'demo' : 'real',
        currency: a.currency ?? 'USD',
        balance: a.loginid === body.loginid ? toNumber(body.balance) : 0,
        accountCategory: a.account_category ?? a.account_type ?? 'trading',
        isDisabled: a.is_disabled === 1,
      }));

    // Always include the authorized account even if account_list is absent.
    if (!accounts.some((a) => a.accountId === body.loginid)) {
      accounts.unshift({
        accountId: body.loginid,
        type: body.is_virtual === 1 ? 'demo' : 'real',
        currency: body.currency ?? 'USD',
        balance: toNumber(body.balance),
        accountCategory: body.is_virtual === 1 ? 'virtual' : 'trading',
        isDisabled: false,
      });
    }

    const session: AuthorizedSession = {
      loginId: body.loginid,
      currency: body.currency ?? 'USD',
      balance: toNumber(body.balance),
      isVirtual: body.is_virtual === 1,
      email: body.email,
      fullName: body.fullname,
      scopes: body.scopes ?? [],
      accounts,
    };

    this.authorizedSession = session;
    this.authorizedAccount = body.loginid;
    this.tokens.set(body.loginid, token);
    this.events.emit('auth', session);

    // Kick off the balance stream for the freshly authorized account.
    this.subscribe('balance', { balance: 1, subscribe: 1 }, (msg) => this.handleBalance(msg));
    return session;
  }

  /**
   * Switch the authorized account. Deriv requires a token per login id; PATs
   * authorize a single account, so we only switch when we hold a token for the
   * target. Otherwise we report why the switch was refused instead of silently
   * leaving the UI pointing at an account we cannot trade.
   */
  async switchAccount(accountId: string): Promise<boolean> {
    if (accountId === this.authorizedAccount) return true;
    const token = this.tokens.get(accountId);
    if (!token) {
      this.events.emit('accountSwitch', {
        accountId,
        authorized: false,
        reason: 'No token for this account. Deriv PATs authorize one account; add a token for this login id to trade it.',
      });
      return false;
    }
    try {
      this.unsubscribe('balance');
      await this.authorize(token);
      this.events.emit('accountSwitch', { accountId, authorized: true });
      return true;
    } catch (err) {
      this.events.emit('accountSwitch', {
        accountId,
        authorized: false,
        reason: (err as Error).message,
      });
      return false;
    }
  }

  /** Register an additional token (e.g. from an OAuth redirect) for switching. */
  registerToken(accountId: string, token: string): void {
    this.tokens.set(accountId, token);
  }

  logout(): void {
    this.authorizedSession = null;
    this.authorizedAccount = null;
    this.unsubscribe('balance');
    this.events.emit('logout', {});
  }

  private handleBalance(msg: DerivResponse): void {
    const body = msg.balance as { balance?: number; currency?: string; loginid?: string } | undefined;
    if (!body) return;
    this.events.emit('balance', {
      balance: toNumber(body.balance),
      currency: body.currency ?? 'USD',
      accountId: body.loginid ?? this.authorizedAccount ?? '',
    });
  }

  // ─────────────────────────────────────────────────────────── market data ──

  /** Subscribe to live ticks for a symbol; returns the last tick immediately. */
  subscribeTicks(symbol: SymbolCode): void {
    this.lastSymbol = symbol;
    this.subscribe(`ticks:${symbol}`, { ticks: symbol, subscribe: 1 }, (msg) => {
      const body = msg.tick ?? msg.ticks;
      const raw = Array.isArray(body) ? body[body.length - 1] : body;
      const t = raw as { epoch?: number; quote?: number; symbol?: string } | undefined;
      if (!t?.quote) return;
      const prev = this.lastTickBySymbol.get(symbol);
      const tick: Tick = {
        symbol,
        epoch: toNumber(t.epoch, Math.floor(Date.now() / 1000)),
        receivedAt: Date.now(),
        quote: toNumber(t.quote),
        change: prev ? roundTo(toNumber(t.quote) - prev.quote, INSTRUMENTS[symbol].pipSize) : 0,
      };
      this.lastTickBySymbol.set(symbol, tick);
      this.events.emit('tick', tick);
    });
  }

  unsubscribeTicks(symbol: SymbolCode): void {
    this.unsubscribe(`ticks:${symbol}`);
  }

  /** Fetch historical candles and keep appending new ones from the tick stream. */
  async loadCandles(symbol: SymbolCode, granularity: Timeframe, count = 300): Promise<Candle[]> {
    const res = await this.request(
      {
        ticks_history: symbol,
        adjust_start_time: 1,
        count,
        end: 'latest',
        style: 'candles',
        granularity,
      },
      `candles:${symbol}:${granularity}`,
    );
    const body = res.candles as Array<{ epoch?: number; open?: number; high?: number; low?: number; close?: number }> | undefined;
    const candles = (body ?? [])
      .map((c) => ({
        time: toNumber(c.epoch),
        open: toNumber(c.open),
        high: toNumber(c.high),
        low: toNumber(c.low),
        close: toNumber(c.close),
      }))
      .filter((c) => c.time > 0 && c.close > 0)
      .sort((a, b) => a.time - b.time);
    this.events.emit('candles', { symbol, granularity, candles });
    return candles;
  }

  /** Aggregate ticks into candles client-side (candle stream is not always offered). */
  ingestTickIntoSeries(tick: Tick, granularity: Timeframe, current: Candle[]): Candle[] {
    const bucket = Math.floor(tick.epoch / granularity) * granularity;
    const next = [...current];
    const last = next[next.length - 1];
    if (last && bucket === last.time) {
      next[next.length - 1] = {
        ...last,
        high: Math.max(last.high, tick.quote),
        low: Math.min(last.low, tick.quote),
        close: tick.quote,
      };
      this.events.emit('candle', { symbol: tick.symbol, granularity, candle: next[next.length - 1] });
      return next;
    }
    if (last && bucket < last.time) return current; // stale tick
    const candle: Candle = {
      time: bucket,
      open: tick.quote,
      high: tick.quote,
      low: tick.quote,
      close: tick.quote,
    };
    next.push(candle);
    this.events.emit('candle', { symbol: tick.symbol, granularity, candle });
    return next;
  }

  // ─────────────────────────────────────────────────────────────── trading ──

  /**
   * Build the contract plan for an order.
   *
   * Deriv lists both MULTUP and MULTDOWN on Boom and Crash — the "one direction
   * only" rule was ours, not the exchange's. Direction selection therefore lives
   * with the operator (Strategy 1 config or the manual ticket) and this method
   * simply maps the chosen side to a contract type.
   */
  static planFor(symbol: SymbolCode, direction: TradeDirection, multiplier = 100): ContractPlan {
    if (!INSTRUMENTS[symbol]) throw new Error(`Unknown symbol ${symbol}`);
    return {
      contractType: CONTRACT_TYPES[direction],
      family: 'multiplier',
      multiplier,
    };
  }

  async getProposal(params: {
    symbol: SymbolCode;
    direction: TradeDirection;
    stake: number;
    currency: string;
    multiplier: number;
    stopLoss?: number;
    takeProfit?: number;
  }): Promise<Proposal> {
    const plan = DerivSocket.planFor(params.symbol, params.direction, params.multiplier);
    const limitOrder: Record<string, number> = {};
    if (params.stopLoss && params.stopLoss > 0) limitOrder.stop_loss = roundTo(params.stopLoss, 2);
    if (params.takeProfit && params.takeProfit > 0) limitOrder.take_profit = roundTo(params.takeProfit, 2);

    const res = await this.request(
      {
        proposal: 1,
        amount: roundTo(params.stake, 2),
        basis: 'stake',
        contract_type: plan.contractType,
        currency: params.currency,
        symbol: params.symbol,
        multiplier: plan.multiplier,
        ...(Object.keys(limitOrder).length ? { limit_order: limitOrder } : {}),
      },
      'proposal',
    );

    const body = res.proposal as {
      id?: string;
      ask_price?: number;
      payout?: number;
      spot?: number;
      spot_time?: number;
    } | undefined;

    if (!body?.id) throw new Error('proposal: no id returned');
    return {
      id: String(body.id),
      askPrice: toNumber(body.ask_price, params.stake),
      payout: toNumber(body.payout),
      spot: toNumber(body.spot),
      spotTime: toNumber(body.spot_time, Math.floor(Date.now() / 1000)),
      contractType: plan.contractType,
      symbol: params.symbol,
    };
  }

  async buy(proposal: Proposal, stake: number): Promise<OpenPosition> {
    const res = await this.request(
      { buy: proposal.id, price: roundTo(stake, 2) },
      'buy',
    );
    const body = res.buy as {
      contract_id?: number | string;
      buy_price?: number;
      longcode?: string;
      start_time?: number;
      payout?: number;
    } | undefined;

    if (!body?.contract_id) throw new Error('buy: no contract id returned');

    const contractId = String(body.contract_id);
    const position: OpenPosition = {
      contractId,
      longcode: body.longcode ?? '',
      symbol: proposal.symbol,
      direction: proposal.contractType === 'MULTUP' || proposal.contractType === 'CALL' ? 'BUY' : 'SELL',
      contractType: proposal.contractType,
      stake: toNumber(body.buy_price, stake),
      entrySpot: proposal.spot,
      currentSpot: proposal.spot,
      profit: 0,
      priceDelta: 0,
      multiplier: 100,
      boughtAt: toNumber(body.start_time, Math.floor(Date.now() / 1000)) * 1000,
      updatedAt: Date.now(),
      stopLoss: null,
      takeProfit: null,
      hardStopPrice: null,
      breakevenArmed: false,
      spikeCaptured: false,
      strategyId: '',
      peakFavourable: 0,
      closing: false,
      simulated: this.isSimulatedTransport,
    };

    this.watchContract(contractId);
    return position;
  }

  /** Subscribe to a single contract's live P/L. */
  watchContract(contractId: string): void {
    this.subscribe(
      `contract:${contractId}`,
      { proposal_open_contract: 1, contract_id: contractId, subscribe: 1 },
      (msg) => this.handleOpenContract(msg),
    );
  }

  unwatchContract(contractId: string): void {
    this.unsubscribe(`contract:${contractId}`);
  }

  /** Subscribe to every open contract on the account (recovery after reload). */
  watchAllOpenContracts(): void {
    this.subscribe(
      'contract:*',
      { proposal_open_contract: 1, subscribe: 1 },
      (msg) => this.handleOpenContract(msg),
    );
  }

  private handleOpenContract(msg: DerivResponse): void {
    const body = msg.proposal_open_contract as {
      contract_id?: number | string;
      symbol?: string;
      contract_type?: string;
      buy_price?: number;
      entry_spot?: number | string;
      current_spot?: number | string;
      profit?: number | string;
      is_sold?: number;
      status?: string;
      sell_price?: number | string;
      exit_tick?: number | string;
      exit_tick_time?: number;
      entry_tick_time?: number;
      purchase_time?: number;
      multiplier?: number;
      longcode?: string;
      date_expiry?: number;
      is_expired?: number;
    } | undefined;

    if (!body?.contract_id) return;
    const contractId = String(body.contract_id);
    const symbol = (body.symbol ?? 'BOOM1000') as SymbolCode;
    const pipSize = INSTRUMENTS[symbol]?.pipSize ?? 2;
    const entrySpot = toNumber(body.entry_spot);
    const currentSpot = toNumber(body.current_spot, entrySpot);
    const contractType = (body.contract_type ?? 'MULTUP') as ContractType;
    const direction: TradeDirection = contractType === 'MULTUP' || contractType === 'CALL' ? 'BUY' : 'SELL';

    const settled = body.is_sold === 1 || body.status === 'sold' || body.status === 'won' || body.status === 'lost';
    const stake = toNumber(body.buy_price);
    const profit = toNumber(body.profit);

    if (!settled) {
      const position: OpenPosition = {
        contractId,
        longcode: body.longcode ?? '',
        symbol,
        direction,
        contractType,
        stake,
        entrySpot: entrySpot || currentSpot,
        currentSpot,
        profit,
        priceDelta: priceDeltaToPoints((currentSpot || 0) - (entrySpot || 0)),
        multiplier: toNumber(body.multiplier, 100),
        boughtAt: toNumber(body.purchase_time ?? body.entry_tick_time, Math.floor(Date.now() / 1000)) * 1000,
        updatedAt: Date.now(),
        stopLoss: null,
        takeProfit: null,
        hardStopPrice: null,
        breakevenArmed: false,
        spikeCaptured: false,
        strategyId: '',
        peakFavourable: Math.max(0, priceDeltaToPoints(currentSpot - entrySpot)),
        closing: false,
        simulated: this.isSimulatedTransport,
      };
      this.events.emit('position', position);
      return;
    }

    // Settled contract → build a receipt.
    const payout = toNumber(body.sell_price);
    const netPnl = roundTo(toNumber(body.profit, payout - stake), 2);
    const outcome: TradeOutcome = netPnl > 0.005 ? 'WIN' : netPnl < -0.005 ? 'LOSS' : 'BREAKEVEN';
    const closed: ClosedTrade = {
      contractId,
      symbol,
      direction,
      contractType,
      stake,
      payout: roundTo(payout || stake + netPnl, 2),
      netPnl,
      entrySpot,
      exitSpot: toNumber(body.exit_tick, currentSpot),
      openedAt: toNumber(body.entry_tick_time ?? body.purchase_time, Math.floor(Date.now() / 1000)) * 1000,
      closedAt: toNumber(body.exit_tick_time, Math.floor(Date.now() / 1000)) * 1000,
      outcome,
      slippagePoints: 0,
      closeReason: 'Deriv settlement',
      strategyId: '',
      simulated: this.isSimulatedTransport,
    };
    this.events.emit('closed', closed);
    this.events.emit('positionRemoved', { contractId });
    this.unwatchContract(contractId);
    void pipSize;
  }

  /**
   * Sell a contract. `expectedPrice` lets the caller measure slippage: we
   * compare the spot at the moment the exit was requested with the spot Deriv
   * reports on the sale.
   */
  async sell(contractId: string, expectedPrice?: number): Promise<{ soldFor: number; profit: number; exitSpot: number }> {
    const res = await this.request({ sell: contractId, price: 0 }, `sell:${contractId}`);
    const body = res.sell as {
      sold_for?: number;
      balance_after?: number;
      transaction_id?: number;
    } | undefined;
    const soldFor = toNumber(body?.sold_for);

    // Ask for the settled contract to get the authoritative exit spot.
    let exitSpot = expectedPrice ?? 0;
    try {
      const settled = await this.request(
        { proposal_open_contract: 1, contract_id: contractId },
        `contract-info:${contractId}`,
      );
      const info = settled.proposal_open_contract as { exit_tick?: number | string; profit?: number | string } | undefined;
      if (info?.exit_tick) exitSpot = toNumber(info.exit_tick);
    } catch {
      /* non-fatal */
    }

    this.unwatchContract(contractId);
    return { soldFor, profit: 0, exitSpot };
  }

  /** Fan out a buy across every authorized account (Deriv's bulk API). */
  async buyForMultipleAccounts(tokens: string[], proposalId: string, price: number): Promise<unknown> {
    const res = await this.request(
      { buy_contract_for_multiple_accounts: 1, tokens, price, proposal_id: proposalId },
      'buy-multi',
    );
    return res.buy_contract_for_multiple_accounts;
  }

  /** Convenience for the UI: current quote for a symbol, with points helper. */
  static stopPriceFor(entry: number, direction: TradeDirection, ticks: number): number {
    const offset = pointsToPrice(ticks);
    return roundTo(direction === 'BUY' ? entry - offset : entry + offset, 4);
  }
}

export type { EntryParams };
