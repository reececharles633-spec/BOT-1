/**
 * Market-data domain types shared by the transport layer, the strategy engine
 * and the UI. Everything here is plain data so it can be serialised across a
 * WebSocket without surprises.
 */

export type SymbolCode = 'BOOM1000' | 'BOOM500' | 'CRASH1000' | 'CRASH500';

export type AssetKind = 'boom' | 'crash';

/** Candlestick granularity in seconds, matching Deriv's `granularity` field. */
export type Timeframe = 60 | 300 | 900;

export const TIMEFRAMES: ReadonlyArray<{ value: Timeframe; label: string }> = [
  { value: 60, label: 'M1' },
  { value: 300, label: 'M5' },
  { value: 900, label: 'M15' },
];

export interface Instrument {
  symbol: SymbolCode;
  label: string;
  shortLabel: string;
  kind: AssetKind;
  /** Decimal places used by Deriv for this symbol tick quotes. */
  pipSize: number;
  /** A Boom/Crash spike occurs on average once every N ticks. */
  spikeEveryTicks: number;
  /** Typical spike magnitude in "points" (quote units, not pips). */
  typicalSpikePoints: number;
  /** Deriv stream emits roughly one tick per this many milliseconds. */
  nominalTickMs: number;
}

/**
 * Boom indices drift down slowly and spike up every ~1000 ticks; Crash indices
 * mirror that behaviour. Only one direction is ever traded on each family —
 * that restriction is enforced in the strategy and again in the order router.
 */
export const INSTRUMENTS: Record<SymbolCode, Instrument> = {
  BOOM1000: {
    symbol: 'BOOM1000',
    label: 'Boom 1000 Index',
    shortLabel: 'Boom 1000',
    kind: 'boom',
    pipSize: 2,
    spikeEveryTicks: 1000,
    typicalSpikePoints: 60,
    nominalTickMs: 2000,
  },
  BOOM500: {
    symbol: 'BOOM500',
    label: 'Boom 500 Index',
    shortLabel: 'Boom 500',
    kind: 'boom',
    pipSize: 2,
    spikeEveryTicks: 500,
    typicalSpikePoints: 35,
    nominalTickMs: 2000,
  },
  CRASH1000: {
    symbol: 'CRASH1000',
    label: 'Crash 1000 Index',
    shortLabel: 'Crash 1000',
    kind: 'crash',
    pipSize: 2,
    spikeEveryTicks: 1000,
    typicalSpikePoints: 60,
    nominalTickMs: 2000,
  },
  CRASH500: {
    symbol: 'CRASH500',
    label: 'Crash 500 Index',
    shortLabel: 'Crash 500',
    kind: 'crash',
    pipSize: 2,
    spikeEveryTicks: 500,
    typicalSpikePoints: 35,
    nominalTickMs: 2000,
  },
};

export const SYMBOL_CODES = Object.keys(INSTRUMENTS) as SymbolCode[];

export interface Tick {
  symbol: SymbolCode;
  /** Unix seconds as delivered by Deriv. */
  epoch: number;
  /** Local high-resolution timestamp in ms (client clock) for latency maths. */
  receivedAt: number;
  quote: number;
  /** Pre-computed signed change vs. the previous tick, in points. */
  change: number;
}

export interface Candle {
  /** Unix seconds at the open of the bar (TradingView `time` field). */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface Quote {
  symbol: SymbolCode;
  price: number;
  change: number;
  epoch: number;
}

export interface Swing {
  /** Bar time the swing was detected on. */
  time: number;
  price: number;
  kind: 'high' | 'low';
  /** Higher = more significant structure. */
  strength: number;
}

export interface Zone {
  id: string;
  kind: 'support' | 'resistance';
  /** Centre of the zone in quote units. */
  price: number;
  /** Half-width of the buffer in quote units. */
  buffer: number;
  low: number;
  high: number;
  /** Number of times price touched the zone (structural confidence). */
  touches: number;
  time: number;
  timeframe: Timeframe;
}
