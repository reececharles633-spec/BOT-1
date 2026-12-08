/**
 * Backtest domain types.
 *
 * A backtest is a *replay* of the live decision path: real historical ticks are
 * pushed through the same `SpikeHunterStrategy` code the terminal runs, against
 * a book that values multiplier contracts with the same formula the exchange
 * uses. Nothing in here simulates "roughly" — every fill, stop and settle is
 * derived from an actual tick that Deriv published.
 */
import type { Candle, SymbolCode, Tick, Timeframe } from './market';
import type { ClosedTrade, TradeDirection } from './trading';
import type { SpikeHunterConfig } from '@/strategies/Strategy1_SpikeHunter';

/** How much history to replay, expressed either as a preset or a custom span. */
export type BacktestPreset = '30m' | '2h' | '6h' | '1d' | '3d' | '1w' | '1M' | 'custom';

export interface BacktestRange {
  preset: BacktestPreset;
  /** Unix seconds, inclusive. */
  from: number;
  /** Unix seconds, inclusive. */
  to: number;
}

export interface BacktestOptions {
  symbol: SymbolCode;
  range: BacktestRange;
  /** Full Strategy 1 configuration — the exact settings used live. */
  config: SpikeHunterConfig;
  /** Starting equity used for the equity curve and the loss cap. */
  startingBalance: number;
  /** Hard daily loss cap in account currency (0 disables). Mirrors risk limits. */
  maxDailyLoss: number;
  /** Multiplier applied to multiplier contracts. */
  multiplier: number;
  /** Research speed. Results are identical; only wall-clock time changes. */
  speed: BacktestSpeed;
}

export type BacktestSpeed = 'instant' | 'fast' | 'realtime';

/**
 * One historical tick together with its pre-computed delta.
 *
 * `change` is the signed move from the *previous* tick. Deriv's tick stream
 * does not include it, so the live terminal derives it the same way.
 */
export interface ReplayTick extends Tick {
  /** Index in the replay series, used for deterministic ordering. */
  index: number;
}

export interface BacktestData {
  symbol: SymbolCode;
  /** Chronological ticks covering exactly `range`. */
  ticks: ReplayTick[];
  /** Candle series pre-aggregated at each timeframe, for charting. */
  candles: Record<Timeframe, Candle[]>;
  source: 'deriv' | 'simulator';
  requestedFrom: number;
  requestedTo: number;
  /** True when the exchange returned less history than requested. */
  truncated: boolean;
  fetchedAt: number;
  /** Number of upstream requests used, so the UI can show the cost. */
  batches: number;
}

/** A single trade as the replay engine actually booked it. */
export interface BacktestTrade extends ClosedTrade {
  /** Tick index of entry and exit, for jumping between chart and table. */
  entryIndex: number;
  exitIndex: number;
  /** Exchange commission charged on the round trip. */
  commission: number;
  /** Multiplier contract P/L before commission. */
  grossPnl: number;
  /** Equity after this trade settled. */
  equityAfter: number;
  /** Which rule closed it — used for the exit-reason breakdown. */
  exitReason:
    | 'spike'
    | 'hard-stop'
    | 'breakeven'
    | 'take-profit'
    | 'trail'
    | 'end-of-data'
    | 'manual';
  /** Adverse excursion while the trade was open, in points. */
  maxAdversePoints: number;
  /** Favourable excursion while the trade was open, in points. */
  maxFavourablePoints: number;
}

export interface BacktestMetrics {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  /** grossProfit / |grossLoss|. Infinity when there were no losses. */
  profitFactor: number;
  /** Average P/L per trade. */
  expectancy: number;
  averageWin: number;
  averageLoss: number;
  largestWin: number;
  largestLoss: number;
  totalCommission: number;
  /** Peak-to-trough equity drawdown in account currency. */
  maxDrawdown: number;
  maxDrawdownPct: number;
  /** Longest run of consecutive losing trades. */
  maxLossStreak: number;
  maxWinStreak: number;
  /** Total points captured, signed. */
  netPoints: number;
  averageHoldSeconds: number;
  /** Trades per hour of replayed market time. */
  tradeFrequency: number;
  startingBalance: number;
  endingBalance: number;
  returnPct: number;
  /** Sharpe-style ratio of mean/std of per-trade returns (not annualised). */
  sharpe: number;
  // exit-reason breakdown
  spikeExits: number;
  hardStopExits: number;
  breakevenExits: number;
  takeProfitExits: number;
  trailExits: number;
  endOfDataExits: number;
  /** How often the strategy actually fired an entry vs. how long it watched. */
  armedPct: number;
  maxConcurrent: number;
}

export interface EquityPoint {
  time: number;
  equity: number;
  drawdown: number;
}

/** A structural zone the strategy would have used at a point in time. */
export interface BacktestZoneMarker {
  time: number;
  price: number;
  kind: 'support' | 'resistance';
  touches: number;
}

export interface BacktestResult {
  id: string;
  ranAt: number;
  options: BacktestOptions;
  data: {
    source: BacktestData['source'];
    ticks: number;
    from: number;
    to: number;
    truncated: boolean;
    symbol: SymbolCode;
    batches: number;
  };
  trades: BacktestTrade[];
  metrics: BacktestMetrics;
  equityCurve: EquityPoint[];
  zones: BacktestZoneMarker[];
  /** Wall-clock ms spent, so the UI can show throughput. */
  elapsedMs: number;
  /** Diagnostics that explain why a run produced no trades. */
  notes: string[];
  /**
   * Replayed ticks, kept so the price chart can be redrawn at any timeframe
   * without a second download. Trimmed for the persisted run history by the
   * store — see `slimResult`.
   */
  ticks?: ReplayTick[];
}

/** Progress callback shape used by the runner and the worker. */
export interface BacktestProgress {
  phase: 'fetching' | 'replaying' | 'aggregating' | 'done';
  /** 0..1 */
  progress: number;
  message: string;
  ticksSoFar?: number;
}

export interface BacktestRunRequest {
  options: BacktestOptions;
  /** Pre-fetched data; when absent the runner fetches it from the socket. */
  data?: BacktestData;
}

/** Minimal socket surface the fetcher needs (satisfied by DerivSocket). */
export interface BacktestDataSource {
  request: (payload: Record<string, unknown>, label?: string) => Promise<unknown>;
}

export interface HistoryBatch {
  times: number[];
  prices: number[];
  /** Deriv echoes the actual window it served. */
  from?: number;
  to?: number;
}

export interface BacktestTradeSummary {
  direction: TradeDirection;
  wins: number;
  losses: number;
  netPnl: number;
}

export type BacktestTab = 'equity' | 'trades' | 'analysis';
