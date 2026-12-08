import type { Candle, Swing, Zone, Timeframe } from '@/types/market';

/** Convert a Deriv quote string/number into a number safely. */
export function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : fallback;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Boom/Crash quotes are 2-dp. Deriv expresses contract stop-loss / take-profit
 * in "points", which for these synthetics equals the quote unit (0.01).
 */
export const POINT_SIZE = 0.01;

export function pointsToPrice(points: number, pipSize = 2): number {
  return roundTo(points * POINT_SIZE, pipSize);
}

export function priceDeltaToPoints(delta: number): number {
  return roundTo(delta / POINT_SIZE, 2);
}

/** Percentage change between two prices, guarding against zero. */
export function pctChange(from: number, to: number): number {
  if (!from) return 0;
  return ((to - from) / from) * 100;
}

/** Simple moving average over the last `period` closes. */
export function sma(candles: Candle[], period: number): number | null {
  if (candles.length < period) return null;
  const slice = candles.slice(-period);
  return slice.reduce((acc, c) => acc + c.close, 0) / period;
}

/** Exponential moving average; seeds from the SMA of the first window. */
export function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let acc = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i += 1) acc = values[i] * k + acc * (1 - k);
  return acc;
}

/** Wilder's ATR over the provided candles. */
export function atr(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = candles.length - period; i < candles.length; i += 1) {
    const prev = candles[i - 1];
    const cur = candles[i];
    if (!prev) continue;
    trs.push(Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)));
  }
  if (!trs.length) return null;
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

/** Standard deviation of a numeric sample. */
export function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/**
 * Fractal swing detection.
 *
 * Interior bars compare against `depth` bars on both sides. The most recent
 * `depth` bars have no right-hand neighbours yet, so a strict fractal window
 * would hide the freshest structure — exactly the swings a zone-based strategy
 * needs. For those bars we compare only against the bars that exist, and record
 * a reduced strength (max `depth - 1`) so a provisional swing never outranks a
 * fully-confirmed one.
 *
 * @param edgeCandidates when true (default) the last `depth` bars may produce
 *   swings; set false for a strictly-lagged, backtest-safe view.
 */
export function findSwings(candles: Candle[], depth = 2, edgeCandidates = true): Swing[] {
  const swings: Swing[] = [];
  const lastIndex = candles.length - 1;

  for (let i = depth; i <= lastIndex; i += 1) {
    const c = candles[i];
    const confirmed = i <= lastIndex - depth;
    if (!confirmed && !edgeCandidates) break;
    // Only the trailing bars are partial; everything else uses a full window.
    const right = confirmed ? depth : Math.min(depth, lastIndex - i);

    let isHigh = true;
    let isLow = true;
    let highStrength = 0;
    let lowStrength = 0;

    for (let j = i - depth; j <= i + right; j += 1) {
      if (j === i) continue;
      if (candles[j].high >= c.high) isHigh = false;
      else highStrength += 1;
      if (candles[j].low <= c.low) isLow = false;
      else lowStrength += 1;
    }

    // A provisional swing needs at least one confirming bar on each side.
    if (!confirmed && right < 1) continue;
    const cap = confirmed ? depth * 2 : depth;
    if (isHigh) {
      swings.push({ time: c.time, price: c.high, kind: 'high', strength: Math.min(highStrength, cap) });
    }
    if (isLow) {
      swings.push({ time: c.time, price: c.low, kind: 'low', strength: Math.min(lowStrength, cap) });
    }
  }
  return swings;
}

/**
 * Cluster swings into support/resistance zones. Swings within `tolerance`
 * (expressed in points) of each other merge, and the cluster centre becomes the
 * zone price. Zones with more touches are ranked higher.
 */
export function buildZones(
  swings: Swing[],
  opts: { tolerance: number; buffer: number; timeframe: Timeframe; limit?: number },
): Zone[] {
  const { tolerance, buffer, timeframe, limit = 6 } = opts;
  const clusters: { price: number; members: Swing[]; kind: Swing['kind'] }[] = [];

  for (const swing of swings) {
    const hit = clusters.find(
      (c) => c.kind === swing.kind && Math.abs(c.price - swing.price) <= tolerance,
    );
    if (hit) {
      hit.members.push(swing);
      // Volume-weighted-ish centre: weight by structural strength.
      const totalWeight = hit.members.reduce((a, m) => a + m.strength + 1, 0);
      hit.price =
        hit.members.reduce((a, m) => a + m.price * (m.strength + 1), 0) / totalWeight;
    } else {
      clusters.push({ price: swing.price, members: [swing], kind: swing.kind });
    }
  }

  return clusters
    .filter((c) => c.members.length >= 1)
    .sort((a, b) => b.members.length - a.members.length)
    .slice(0, limit)
    .map((c, index) => {
      const price = roundTo(c.price, 4);
      return {
        id: `${timeframe}-${c.kind}-${price}-${index}`,
        kind: c.kind === 'high' ? 'resistance' : 'support',
        price,
        buffer,
        low: price - buffer,
        high: price + buffer,
        touches: c.members.length,
        time: Math.max(...c.members.map((m) => m.time)),
        timeframe,
      } satisfies Zone;
    });
}

/** Merge candles from an array of ticks (used by the simulator and fallback aggregation). */
export function aggregateTicksToCandles(
  ticks: { epoch: number; quote: number }[],
  granularity: number,
): Candle[] {
  const map = new Map<number, Candle>();
  for (const t of ticks) {
    const bucket = Math.floor(t.epoch / granularity) * granularity;
    const existing = map.get(bucket);
    if (existing) {
      existing.high = Math.max(existing.high, t.quote);
      existing.low = Math.min(existing.low, t.quote);
      existing.close = t.quote;
    } else {
      map.set(bucket, {
        time: bucket,
        open: t.quote,
        high: t.quote,
        low: t.quote,
        close: t.quote,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

/** True when a candle timestamp already exists in the series. */
export function upsertCandle(series: Candle[], candle: Candle): Candle[] {
  if (!series.length) return [candle];
  const last = series[series.length - 1];
  if (candle.time === last.time) {
    return [...series.slice(0, -1), candle];
  }
  if (candle.time > last.time) {
    return [...series, candle];
  }
  // Out-of-order insert (reconnect replay) — splice into place.
  const next = [...series];
  const idx = next.findIndex((c) => c.time === candle.time);
  if (idx >= 0) next[idx] = candle;
  else next.push(candle);
  return next.sort((a, b) => a.time - b.time);
}

/** Keep arrays bounded so long sessions don't leak memory. */
export function capSeries<T>(series: T[], max: number): T[] {
  return series.length > max ? series.slice(series.length - max) : series;
}
