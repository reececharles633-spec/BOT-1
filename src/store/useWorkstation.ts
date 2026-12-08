/**
 * useWorkstation — the single source of truth for the UI.
 * ---------------------------------------------------------------------------
 * Wiring order matters here:
 *   socket events → candles/ticks → market state → strategy manager → orders
 * Everything the operator can change (token, symbol, config, risk limits) is
 * persisted, and every persisted value is validated on rehydrate so a corrupted
 * localStorage entry can never inject an unsafe setting.
 */
import { create } from 'zustand';
import { DerivSocket, type SocketLike } from '@/services/derivSocket';
import { BrowserSimulatorSocket } from '@/services/browserSimulator';
import { StrategyManager } from '@/strategies/StrategyManager';
import { SpikeHunterStrategy, DEFAULT_SPIKE_CONFIG, type SpikeHunterConfig } from '@/strategies/Strategy1_SpikeHunter';
import type { Candle, SymbolCode, Tick, Timeframe } from '@/types/market';
import { INSTRUMENTS, TIMEFRAMES } from '@/types/market';
import type {
  AuthorizedSession,
  ClosedTrade,
  ConnectionStatus,
  DerivAccount,
  LogEntry,
  LogFilter,
  OpenPosition,
  RiskLimits,
  TransportMode,
} from '@/types/trading';
import type { MarketState } from '@/types/strategy';
import { capSeries, roundTo } from '@/lib/indicators';
import { patchPosition, removePosition, upsertClosedTrade, upsertPosition } from '@/lib/ledger';
import { loadJSON, loadToken, saveJSON, saveToken, clearToken } from './persistence';

const MAX_LOGS = 400;
const MAX_TRADES = 300;
const CANDLE_LIMIT = 500;

export interface WorkstationState {
  // ── connection ──────────────────────────────────────────────────────────
  status: ConnectionStatus;
  transport: TransportMode;
  latencyMs: number | null;
  serverTimeOffsetMs: number;
  appId: string;

  // ── account ─────────────────────────────────────────────────────────────
  session: AuthorizedSession | null;
  accounts: DerivAccount[];
  activeAccountId: string | null;
  balance: number;
  currency: string;
  reauthPrompt: string | null;

  // ── market ──────────────────────────────────────────────────────────────
  symbol: SymbolCode;
  timeframe: Timeframe;
  candles: Record<Timeframe, Candle[]>;
  lastTick: Tick | null;
  tickRatePerMin: number;

  // ── trading ─────────────────────────────────────────────────────────────
  positions: OpenPosition[];
  closedTrades: ClosedTrade[];
  risk: RiskLimits;
  /** Deriv multiplier scale for every multiplier contract (default 100). */
  multiplier: number;

  // ── strategy ────────────────────────────────────────────────────────────
  strategyConfig: SpikeHunterConfig;
  strategyEnabled: boolean;

  // ── ui ──────────────────────────────────────────────────────────────────
  logs: LogEntry[];
  logFilter: LogFilter;
  settingsOpen: boolean;
  confirmRealTrading: boolean;
  lastKillAt: number | null;

  // ── actions ─────────────────────────────────────────────────────────────
  initialise: () => void;
  shutdown: () => void;
  setSymbol: (symbol: SymbolCode) => void;
  setTimeframe: (tf: Timeframe) => void;
  setLogFilter: (filter: LogFilter) => void;
  setSettingsOpen: (open: boolean) => void;
  connectWithToken: (token: string, remember: boolean) => Promise<void>;
  disconnect: () => void;
  switchAccount: (accountId: string) => Promise<void>;
  setStrategyEnabled: (enabled: boolean) => Promise<void>;
  updateStrategyConfig: (patch: Partial<SpikeHunterConfig>) => void;
  updateRisk: (patch: Partial<RiskLimits>) => void;
  setMultiplier: (multiplier: number) => void;
  closePosition: (contractId: string) => Promise<void>;
  killAll: () => Promise<void>;
  manualBuy: (direction: 'BUY' | 'SELL', stake: number, contracts?: number) => Promise<void>;
  log: (level: LogEntry['level'], message: string) => void;
  clearLogs: () => void;
  getMarketState: () => MarketState;
}

// ── module-scoped singletons (not part of React state) ─────────────────────
let socket: DerivSocket | null = null;
let manager: StrategyManager | null = null;
let strategy1: SpikeHunterStrategy | null = null;
let tickTimestamps: number[] = [];
let lastCandleEmit: Record<Timeframe, number> = { 60: 0, 300: 0, 900: 0 };
let socketUnsubscribers: Array<() => void> = [];
let initGuard = false;

const DEFAULT_RISK: RiskLimits = {
  maxStakePerTrade: 5,
  maxOpenPositions: 3,
  maxDailyLoss: 25,
  tradingHalted: false,
  allowRealTrading: false,
};

const sanitiseConfig = (value: unknown): SpikeHunterConfig => {
  const raw = (value ?? {}) as Partial<SpikeHunterConfig>;
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    symbol: (['BOOM1000', 'BOOM500', 'CRASH1000', 'CRASH500'] as const).includes(raw.symbol as SymbolCode)
      ? (raw.symbol as SymbolCode)
      : DEFAULT_SPIKE_CONFIG.symbol,
    direction: (['auto', 'buy', 'sell'] as const).includes(raw.direction as never)
      ? (raw.direction as SpikeHunterConfig['direction'])
      : DEFAULT_SPIKE_CONFIG.direction,
    stake: num(raw.stake, DEFAULT_SPIKE_CONFIG.stake, 0.01, 100),
    stopLossTicks: num(raw.stopLossTicks, DEFAULT_SPIKE_CONFIG.stopLossTicks, 1, 500),
    spikeThresholdPips: num(raw.spikeThresholdPips, DEFAULT_SPIKE_CONFIG.spikeThresholdPips, 1, 500),
    breakevenTicks: num(raw.breakevenTicks, DEFAULT_SPIKE_CONFIG.breakevenTicks, 0, 500),
    maxConcurrentTrades: num(raw.maxConcurrentTrades, DEFAULT_SPIKE_CONFIG.maxConcurrentTrades, 1, 10),
    contractsPerSignal: num(raw.contractsPerSignal, DEFAULT_SPIKE_CONFIG.contractsPerSignal, 1, 10),
    zoneLookbackBars: num(raw.zoneLookbackBars, DEFAULT_SPIKE_CONFIG.zoneLookbackBars, 10, 300),
    zoneBufferPips: num(raw.zoneBufferPips, DEFAULT_SPIKE_CONFIG.zoneBufferPips, 1, 200),
    closeOnSpike: raw.closeOnSpike ?? DEFAULT_SPIKE_CONFIG.closeOnSpike,
    trailCandles: num(raw.trailCandles, DEFAULT_SPIKE_CONFIG.trailCandles, 1, 20),
    minZoneTouches: num(raw.minZoneTouches, DEFAULT_SPIKE_CONFIG.minZoneTouches, 1, 10),
    cooldownSeconds: num(raw.cooldownSeconds, DEFAULT_SPIKE_CONFIG.cooldownSeconds, 0, 600),
    takeProfitTicks: num(raw.takeProfitTicks, DEFAULT_SPIKE_CONFIG.takeProfitTicks, 0, 1000),
  };
};

const sanitiseRisk = (value: unknown): RiskLimits => {
  const raw = (value ?? {}) as Partial<RiskLimits>;
  return {
    maxStakePerTrade: Math.min(1000, Math.max(0.01, Number(raw.maxStakePerTrade) || DEFAULT_RISK.maxStakePerTrade)),
    maxOpenPositions: Math.min(50, Math.max(0, Number(raw.maxOpenPositions) ?? DEFAULT_RISK.maxOpenPositions)),
    maxDailyLoss: Math.min(10000, Math.max(0, Number(raw.maxDailyLoss) ?? DEFAULT_RISK.maxDailyLoss)),
    tradingHalted: false,
    // Never restore real-trading consent across reloads — it must be re-granted.
    allowRealTrading: false,
  };
};

/**
 * Decide where the data comes from.
 *
 * Order of precedence:
 *  1. `?transport=` query parameter (explicit operator choice, always wins).
 *  2. The hosted build on a serverless platform: no WebSocket server exists, so
 *     fall back to the in-browser simulator instead of a feed that can never
 *     connect.
 *  3. Local/self-hosted: the relay, which enforces limits server-side.
 */
const resolvedTransport = (): { url: string; mode: TransportMode } => {
  const params = new URLSearchParams(window.location.search);
  const forced = params.get('transport');
  const appId = import.meta.env.VITE_DERIV_APP_ID ?? '1089';
  const wsOrigin = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;

  if (forced === 'simulator' || forced === 'browser-sim' || forced === 'relay' || forced === 'direct') {
    if (forced === 'browser-sim') return { url: 'browser-sim', mode: 'browser-sim' };
    if (forced === 'simulator') return { url: `${wsOrigin}/sim`, mode: 'simulator' };
    if (forced === 'relay') return { url: `${wsOrigin}/relay`, mode: 'relay' };
    return { url: `wss://ws.derivws.com/websockets/v3?app_id=${appId}`, mode: 'direct' };
  }

  // Serverless hosting (Vercel et al.) cannot host the Node relay.
  if (import.meta.env.VITE_SERVERLESS_HOSTING === 'true') {
    return { url: 'browser-sim', mode: 'browser-sim' };
  }

  return { url: `${wsOrigin}/relay`, mode: 'relay' };
};

export const useWorkstation = create<WorkstationState>((set, get) => {
  const pushLog = (level: LogEntry['level'], message: string) => {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: Date.now(),
      level,
      message,
    };
    set((state) => ({ logs: [...state.logs, entry].slice(-MAX_LOGS) }));
  };

  const persistConfig = (config: SpikeHunterConfig) => saveJSON('strategy1', config);
  const persistRisk = (risk: RiskLimits) => saveJSON('risk', risk);
  const persistUi = (patch: Record<string, unknown>) => saveJSON('ui', { ...loadJSON('ui', {}), ...patch });
  /** Deriv offers 1..x multipliers on these synthetics; 100 is the desk default. */
  const sanitiseMultiplier = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(300, Math.max(1, Math.round(n))) : 100;
  };

  return {
    status: 'idle',
    transport: 'relay',
    latencyMs: null,
    serverTimeOffsetMs: 0,
    appId: '1089',

    session: null,
    accounts: [],
    activeAccountId: null,
    balance: 0,
    currency: 'USD',
    reauthPrompt: null,

    symbol: (loadJSON('ui', {}) as { symbol?: SymbolCode }).symbol ?? 'BOOM1000',
    timeframe: ((loadJSON('ui', {}) as { timeframe?: Timeframe }).timeframe ?? 60) as Timeframe,
    candles: { 60: [], 300: [], 900: [] },
    lastTick: null,
    tickRatePerMin: 0,

    positions: [],
    closedTrades: [],
    risk: sanitiseRisk(loadJSON('risk', DEFAULT_RISK)),
    multiplier: sanitiseMultiplier((loadJSON('ui', {}) as { multiplier?: number }).multiplier),

    strategyConfig: sanitiseConfig(loadJSON('strategy1', DEFAULT_SPIKE_CONFIG)),
    strategyEnabled: Boolean((loadJSON('ui', {}) as { strategyEnabled?: boolean }).strategyEnabled ?? false),

    logs: [],
    logFilter: 'All',
    settingsOpen: false,
    confirmRealTrading: false,
    lastKillAt: null,

    log: (level, message) => pushLog(level, message),

    clearLogs: () => set({ logs: [] }),

    getMarketState: () => {
      const state = get();
      const tick = state.lastTick;
      const deltas = state.candles[60].slice(-40).map((c, i, arr) => (i === 0 ? 0 : c.close - arr[i - 1].close));
      return {
        symbol: state.symbol,
        lastTick: tick,
        candles: state.candles,
        zones: [],
        recentDeltas: deltas,
        volatility: deltas.length ? Math.sqrt(deltas.reduce((a, b) => a + b * b, 0) / deltas.length) : 0,
        serverTime: Date.now() + state.serverTimeOffsetMs,
      };
    },

    // ────────────────────────────────────────────────────────── initialise ──
    initialise: () => {
      if (initGuard) return;
      initGuard = true;

      const { url, mode } = resolvedTransport();
      // The browser simulator exposes the same WebSocket surface DerivSocket
      // uses, so the client code below is identical in every mode.
      const transportSocket: SocketLike =
        mode === 'browser-sim'
          ? new BrowserSimulatorSocket()
          : (new WebSocket(url) as unknown as SocketLike);
      socket = new DerivSocket({ url, mode, socketFactory: () => transportSocket });
      set({ transport: mode });

      const offStatus = socket.events.on('status', ({ status, transport, latencyMs, attempt }) => {
        set({ status, transport, latencyMs });
        if (status === 'connected') {
          pushLog('INFO', `WebSocket connected to ${transport === 'simulator' ? 'local simulator' : transport === 'relay' ? 'relay → Deriv' : 'Deriv'}${latencyMs ? ` (latency: ${latencyMs}ms)` : ''}`);
        }
        if (status === 'reconnecting') pushLog('SYSTEM', `Connection lost — reconnecting (attempt ${attempt}).`);
        if (status === 'disconnected') pushLog('ERROR', 'WebSocket disconnected.');
      });

      const offLatency = socket.events.on('latency', ({ ms }) => set({ latencyMs: ms }));

      const offAuth = socket.events.on('auth', (session: AuthorizedSession) => {
        
        set({
          session,
          accounts: session.accounts,
          activeAccountId: session.loginId,
          balance: session.balance,
          currency: session.currency,
          reauthPrompt: null,
          // Real accounts always start with the safety latch engaged.
          risk: { ...get().risk, allowRealTrading: false },
          confirmRealTrading: false,
        });
        const summary = session.accounts
          .map((a) => `${a.accountId} (${a.type === 'demo' ? 'Demo' : 'Real'})`)
          .join(', ');
        pushLog('AUTH', `Loaded accounts: ${summary || session.loginId}`);
        pushLog('INFO', `Authorized ${session.loginId} — ${session.currency} ${session.balance.toFixed(2)} available.`);
      });

      const offBalance = socket.events.on('balance', ({ balance, currency }) => {
        set((state) => ({
          balance,
          currency,
          accounts: state.accounts.map((a) =>
            a.accountId === state.activeAccountId ? { ...a, balance } : a,
          ),
        }));
      });

      const offAccountSwitch = socket.events.on('accountSwitch', ({ authorized, reason }) => {
        if (!authorized) {
          pushLog('ERROR', `Account switch refused: ${reason}`);
          set({ reauthPrompt: reason ?? 'Account switch refused.' });
        } else {
          set({ reauthPrompt: null });
        }
      });

      const offError = socket.events.on('error', ({ message, fatal }) => {
        pushLog(fatal ? 'ERROR' : 'SYSTEM', message);
      });

      const offNotice = socket.events.on('notice', ({ message }) => pushLog('SYSTEM', message));

      const offTick = socket.events.on('tick', (tick: Tick) => {
        const state = get();
        if (tick.symbol !== state.symbol) return;

        // Maintain candle series from ticks for every subscribed timeframe.
        const next = { ...state.candles };
        for (const { value } of TIMEFRAMES) {
          next[value] = capSeries(
            socket!.ingestTickIntoSeries(tick, value, state.candles[value]),
            CANDLE_LIMIT,
          );
        }

        // Tick-rate meter (ticks in the last 60s).
        const now = Date.now();
        tickTimestamps.push(now);
        tickTimestamps = tickTimestamps.filter((t) => now - t < 60_000);

        set({ lastTick: tick, candles: next, tickRatePerMin: tickTimestamps.length });

        // Dispatch to strategies.
        manager?.dispatchTick(tick, get().getMarketState());

        // Emit closed-candle updates to strategies at most once per second.
        const m1 = next[60];
        const lastCandle = m1[m1.length - 1];
        if (lastCandle && now - (lastCandleEmit[60] ?? 0) > 1000) {
          lastCandleEmit[60] = now;
          manager?.dispatchCandle(lastCandle, 60);
        }
      });

      const offCandles = socket.events.on('candles', ({ symbol, granularity, candles }) => {
        if (symbol !== get().symbol) return;
        set((state) => ({
          candles: { ...state.candles, [granularity]: capSeries(candles, CANDLE_LIMIT) },
        }));
      });

      const offPosition = socket.events.on('position', (incoming: OpenPosition) => {
        set((state) => ({ positions: upsertPosition(state.positions, incoming) }));
      });

      const offRemoved = socket.events.on('positionRemoved', ({ contractId }) => {
        set((state) => ({ positions: removePosition(state.positions, contractId) }));
      });

      const offClosed = socket.events.on('closed', (incoming: ClosedTrade) => {
        const state = get();
        const known = state.positions.find((p) => p.contractId === incoming.contractId);
        const enriched: ClosedTrade = {
          ...incoming,
          strategyId: known?.strategyId ?? incoming.strategyId ?? 'external',
          // Slippage is measured against the price we *requested* the exit at.
          slippagePoints: known ? roundTo((incoming.exitSpot - known.currentSpot) / 0.01, 2) : incoming.slippagePoints,
          closeReason: incoming.closeReason === 'Deriv settlement' ? 'Deriv settlement' : incoming.closeReason,
        };

        set((current) => ({
          closedTrades: upsertClosedTrade(current.closedTrades, enriched).slice(0, MAX_TRADES),
          positions: removePosition(current.positions, incoming.contractId),
        }));

        const booked = get().closedTrades.find((t) => t.contractId === incoming.contractId);
        pushLog(
          'ORDER',
          `Settled #${incoming.contractId} ${incoming.symbol} — ${booked?.outcome ?? incoming.outcome} net ${
            incoming.netPnl >= 0 ? '+' : ''
          }${incoming.netPnl.toFixed(2)} (${booked?.closeReason ?? incoming.closeReason}).`,
        );
      });

      socketUnsubscribers = [
        offStatus, offLatency, offAuth, offBalance, offAccountSwitch, offError, offNotice,
        offTick, offCandles, offPosition, offRemoved, offClosed,
      ];

      // ── strategy wiring ──
      manager = new StrategyManager({
        socket,
        log: pushLog,
        getRisk: () => get().risk,
        getCurrency: () => get().currency,
        getAccountType: () => (get().session?.isVirtual ? 'demo' : 'real'),
        getMultiplier: () => get().multiplier,
        getPositions: () => get().positions,
        getClosedTrades: () => get().closedTrades,
        onPositionOpened: (position) =>
          set((state) => ({ positions: upsertPosition(state.positions, position) })),
        onPositionUpdated: (contractId, patch) =>
          set((state) => ({ positions: patchPosition(state.positions, contractId, patch) })),
        onPositionClosed: (trade) => {
          set((state) => ({
            closedTrades: upsertClosedTrade(state.closedTrades, trade).slice(0, MAX_TRADES),
            positions: removePosition(state.positions, trade.contractId),
          }));
        },
      });

      strategy1 = new SpikeHunterStrategy(get().strategyConfig, manager.createContext());
      strategy1.enabled = get().strategyEnabled;
      manager.register(strategy1);
      manager.start();

      socket.connect();

      // Default data stream.
      void bootstrapMarket(get().symbol);

      const stored = loadToken();
      if (stored?.token) {
        pushLog('SYSTEM', 'Restoring saved session…');
        void get().connectWithToken(stored.token, stored.remember).catch(() => undefined);
      }
    },

    shutdown: () => {
      for (const off of socketUnsubscribers) off();
      socketUnsubscribers = [];
      manager?.stop();
      manager = null;
      strategy1 = null;
      socket?.disconnect();
      socket = null;
      initGuard = false;
    },

    // ───────────────────────────────────────────────────────────── account ──
    connectWithToken: async (token: string, remember: boolean) => {
      if (!socket) {
        get().initialise();
      }
      if (!socket) throw new Error('Socket unavailable');
      const trimmed = token.trim();
      if (!trimmed) throw new Error('Token is empty');
      pushLog('AUTH', 'Authorizing with Personal Access Token…');
      try {
        const session = await socket.authorize(trimmed);
        saveToken({ token: trimmed, remember, loginId: session.loginId, savedAt: Date.now() });
        socket.watchAllOpenContracts();
        set({ reauthPrompt: null, settingsOpen: false });
      } catch (err) {
        pushLog('ERROR', `Authorization failed: ${(err as Error).message}`);
        set({ reauthPrompt: (err as Error).message });
        throw err;
      }
    },

    disconnect: () => {
      socket?.logout();
      clearToken();
      strategy1?.reset();
      set({
        session: null,
        accounts: [],
        activeAccountId: null,
        balance: 0,
        positions: [],
        closedTrades: [],
        reauthPrompt: null,
        strategyEnabled: false,
      });
      if (strategy1) strategy1.enabled = false;
      pushLog('AUTH', 'Signed out. Stored token cleared.');
    },

    switchAccount: async (accountId: string) => {
      if (!socket) return;
      const target = get().accounts.find((a) => a.accountId === accountId);
      if (!target) return;
      if (target.type === 'real' && !get().risk.allowRealTrading) {
        const reason = 'Enable “Allow real-money trading” in Risk Controls before switching to a live account.';
        pushLog('RISK', reason);
        set({ reauthPrompt: reason });
        return;
      }
      // Switching accounts changes the ledger entirely — never carry positions across.
      if (get().positions.length > 0) {
        pushLog('RISK', 'Close all positions before switching accounts.');
        set({ reauthPrompt: 'Close all open positions before switching accounts.' });
        return;
      }
      strategy1?.reset();
      const ok = await socket.switchAccount(accountId);
      if (ok) {
        set({ closedTrades: [], positions: [], lastTick: null });
        pushLog('AUTH', `Switched to ${accountId} (${target.type}). Ledger reset for the new account.`);
        void bootstrapMarket(get().symbol);
      }
    },

    // ────────────────────────────────────────────────────────────── market ──
    setSymbol: (symbol: SymbolCode) => {
      const previous = get().symbol;
      if (previous === symbol) return;
      socket?.unsubscribeTicks(previous);
      strategy1?.reset();
      tickTimestamps = [];
      lastCandleEmit = { 60: 0, 300: 0, 900: 0 };
      set({
        symbol,
        candles: { 60: [], 300: [], 900: [] },
        lastTick: null,
        tickRatePerMin: 0,
        strategyConfig: { ...get().strategyConfig, symbol },
      });
      persistUi({ symbol });
      pushLog('INFO', `Switched chart to ${INSTRUMENTS[symbol].label}.`);
      void bootstrapMarket(symbol);
    },

    setTimeframe: (timeframe: Timeframe) => {
      set({ timeframe });
      persistUi({ timeframe });
    },

    setLogFilter: (logFilter: LogFilter) => set({ logFilter }),

    setSettingsOpen: (settingsOpen: boolean) => set({ settingsOpen }),

    // ──────────────────────────────────────────────────────────── strategy ──
    setStrategyEnabled: async (enabled: boolean) => {
      if (!socket) get().initialise();
      if (enabled) {
        if (!get().session) {
          pushLog('RISK', 'Cannot arm the strategy without an authorized account.');
          set({ settingsOpen: true, reauthPrompt: 'Authorize a Deriv account before arming the strategy.' });
          return;
        }
        const gate = manager?.createContext().isTradingAllowed();
        if (gate && !gate.allowed) {
          pushLog('RISK', `Strategy not armed: ${gate.reason}`);
          return;
        }
        // Fresh structure each time it is armed.
        strategy1?.reset();
        if (strategy1) strategy1.enabled = true;
        set({ strategyEnabled: true });
        pushLog('STRAT1', `Strategy 1 ARMED on ${INSTRUMENTS[get().strategyConfig.symbol].label} — scanning for ${INSTRUMENTS[get().strategyConfig.symbol].kind === 'boom' ? 'support' : 'resistance'} zones.`);
      } else {
        if (strategy1) strategy1.enabled = false;
        strategy1?.reset();
        set({ strategyEnabled: false });
        pushLog('STRAT1', 'Strategy 1 disarmed. Open positions are left untouched — use close or KILL ALL.');
      }
      persistUi({ strategyEnabled: enabled });
    },

    updateStrategyConfig: (patch: Partial<SpikeHunterConfig>) => {
      const next = sanitiseConfig({ ...get().strategyConfig, ...patch });
      set({ strategyConfig: next });
      strategy1?.updateConfig(next);
      persistConfig(next);
    },

    setMultiplier: (multiplier) => {
      const next = sanitiseMultiplier(multiplier);
      set({ multiplier: next });
      persistUi({ multiplier: next });
      pushLog('RISK', `Contract multiplier set to x${next} — applies to new entries only.`);
    },

    updateRisk: (patch: Partial<RiskLimits>) => {
      const next = sanitiseRisk({ ...get().risk, ...patch });
      set({ risk: next });
      persistRisk(next);
      if (patch.allowRealTrading !== undefined) {
        pushLog('RISK', next.allowRealTrading ? 'Real-money trading ENABLED for this session.' : 'Real-money trading disabled.');
      }
      if (patch.tradingHalted !== undefined) {
        pushLog('RISK', next.tradingHalted ? 'Trading HALTED — no new entries will be routed.' : 'Trading resumed.');
      }
    },

    // ────────────────────────────────────────────────────────────── orders ──
    closePosition: async (contractId: string) => {
      if (!manager) return;
      try {
        await manager.closePosition(contractId, 'Manual close');
      } catch (err) {
        pushLog('ERROR', `Close failed: ${(err as Error).message}`);
      }
    },

    killAll: async () => {
      if (!manager) return;
      set({ lastKillAt: Date.now() });
      await manager.closeAll('KILL ALL — operator panic button');
    },

    manualBuy: async (direction, stake, contracts) => {
      if (!manager) return;
      const cfg = get().strategyConfig;
      const count = Math.max(1, Math.round(contracts ?? cfg.contractsPerSignal));
      const natural: 'BUY' | 'SELL' = cfg.symbol.startsWith('BOOM') ? 'BUY' : 'SELL';
      const against = direction !== natural;

      if (against) {
        pushLog(
          'RISK',
          `Manual ${direction} on ${cfg.symbol} is against the ${natural === 'BUY' ? 'upward' : 'downward'} spike bias. Order is routed as requested and excluded from Strategy 1's spike statistics.`,
        );
      }

      // Sequential like a strategy batch: contract ids are assigned one at a
      // time and a rejection should stop the rest rather than spam the desk.
      for (let i = 0; i < count; i += 1) {
        const position = await manager.executeEntry({
          symbol: cfg.symbol,
          direction,
          stake,
          stopLossTicks: cfg.stopLossTicks,
          takeProfitTicks: cfg.takeProfitTicks || undefined,
          strategyId: 'manual',
          reason: count > 1 ? `Manual order from ticket · ${i + 1}/${count}` : 'Manual order from ticket',
          manualDirection: against,
          multiplier: get().multiplier,
        });
        if (!position) break;
      }
      if (count > 1) pushLog('ORDER', `Manual ticket fired ${count} contract(s) of ${stake.toFixed(2)} ${get().currency}.`);
    },
  };
});

/** Load historical candles and subscribe to the live tick stream. */
async function bootstrapMarket(symbol: SymbolCode): Promise<void> {
  if (!socket) return;
  const state = useWorkstation.getState();
  try {
    for (const { value } of TIMEFRAMES) {
      await socket.loadCandles(symbol, value, 300);
    }
    socket.subscribeTicks(symbol);
    state.log('INFO', `Subscribed to ${INSTRUMENTS[symbol].label} ticks (${TIMEFRAMES.length} timeframes loaded).`);
  } catch (err) {
    state.log('ERROR', `Market bootstrap failed: ${(err as Error).message}`);
    // Still try the tick stream — history can fail while ticks work.
    socket?.subscribeTicks(symbol);
  }
}

/** Exposed for components that need direct socket access (e.g. manual orders). */
export function getSocket(): DerivSocket | null {
  return socket;
}

export function getStrategy(): SpikeHunterStrategy | null {
  return strategy1;
}

export function getManager(): StrategyManager | null {
  return manager;
}
