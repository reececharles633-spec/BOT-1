import type { Candle, SymbolCode, Tick, Timeframe, Zone } from '../types/market';
import type { ClosedTrade, EntryParams, OpenPosition, TradeDirection } from '../types/trading';

/** Immutable snapshot handed to strategies on every tick. */
export interface MarketState {
  symbol: SymbolCode;
  lastTick: Tick | null;
  /** Latest candle for each timeframe, keyed by granularity. */
  candles: Record<Timeframe, Candle[]>;
  /** Structure zones derived from the higher timeframes. */
  zones: Zone[];
  /** Rolling tick deltas (points) used for spike statistics. */
  recentDeltas: number[];
  /** Tick "velocity" measured over the last 20 ticks. */
  volatility: number;
  serverTime: number;
}

/** What Strategy 1 concluded about the current setup. */
export type SetupState = 'IDLE' | 'WATCHING' | 'ARMED' | 'IN_POSITION' | 'COOLDOWN' | 'PAUSED';

export interface StrategyStatus {
  id: string;
  state: SetupState;
  /** Human-readable current reasoning, surfaced in the UI. */
  message: string;
  /** Zone currently being watched, if any. */
  activeZone: Zone | null;
  /** Price distance to the armed zone, in points. */
  distanceToZone: number | null;
  entriesToday: number;
  spikesCaptured: number;
  lastSignalAt: number | null;
  /** Direction the strategy is permitted to trade for the active symbol. */
  allowedDirection: TradeDirection | null;
}

/** Callbacks the strategy uses to talk to the rest of the system. */
export interface StrategyContext {
  log(level: 'STRAT1' | 'INFO' | 'ERROR' | 'RISK', message: string): void;
  executeEntry(params: EntryParams): Promise<OpenPosition | null>;
  closePosition(contractId: string, reason: string, expectedPrice?: number): Promise<void>;
  updatePosition(contractId: string, patch: Partial<OpenPosition>): void;
  getOpenPositions(): OpenPosition[];
  getClosedTrades(): ClosedTrade[];
  isTradingAllowed(): { allowed: boolean; reason?: string };
  now(): number;
  /** Multiplier scale for contracts opened by this strategy (default 100). */
  getMultiplier?(): number;
}

/**
 * Extensible strategy contract. Strategy 2+ can implement this interface and be
 * registered with the StrategyManager without touching the UI or transport.
 */
export interface ITradingStrategy {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  enabled: boolean;
  onTick(tick: Tick, marketState: MarketState): Promise<void>;
  onCandle(candle: Candle, timeframe: Timeframe): Promise<void>;
  executeEntry(params: EntryParams): Promise<OpenPosition | null>;
  manageOpenTrades(): Promise<void>;
  /** Called once per second by the manager, for time-based exits/cooldowns. */
  onHeartbeat(): Promise<void>;
  getStatus(): StrategyStatus;
  /** Reset counters and state, e.g. on account switch or symbol change. */
  reset(): void;
}
