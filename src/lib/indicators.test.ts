import { describe, it, expect } from 'vitest';
import {
  aggregateTicksToCandles,
  buildZones,
  capSeries,
  findSwings,
  pointsToPrice,
  priceDeltaToPoints,
  upsertCandle,
  atr,
} from './indicators';
import type { Candle } from '@/types/market';

const bar = (time: number, open: number, high: number, low: number, close: number): Candle => ({
  time,
  open,
  high,
  low,
  close,
});

describe('point conversions', () => {
  it('treats one point as 0.01 for synthetic indices', () => {
    expect(pointsToPrice(15)).toBeCloseTo(0.15, 6);
    expect(priceDeltaToPoints(0.15)).toBeCloseTo(15, 6);
  });

  it('round-trips negative excursions', () => {
    expect(priceDeltaToPoints(-0.31)).toBeCloseTo(-31, 6);
  });
});

describe('swing + zone detection', () => {
  // A clean zig-zag with obvious turning points.
  const series: Candle[] = [
    bar(0, 100, 101, 99, 100),
    bar(1, 100, 104, 99, 103),
    bar(2, 103, 106, 102, 105), // swing high @106
    bar(3, 105, 105, 100, 101),
    bar(4, 101, 102, 96, 97), // swing low @96
    bar(5, 97, 101, 96, 100),
    bar(6, 100, 105, 99, 104),
    bar(7, 104, 106.4, 103, 105), // swing high near 106 → cluster
    bar(8, 105, 105, 99, 100),
    bar(9, 100, 101, 95.8, 99), // swing low near 96 → cluster
    bar(10, 99, 100, 99, 100),
  ];

  it('finds swing highs and lows', () => {
    const swings = findSwings(series, 2);
    const highs = swings.filter((s) => s.kind === 'high');
    const lows = swings.filter((s) => s.kind === 'low');
    expect(highs.length).toBeGreaterThan(0);
    expect(lows.length).toBeGreaterThan(0);
    expect(highs.some((h) => Math.abs(h.price - 106) < 0.6)).toBe(true);
    expect(lows.some((l) => Math.abs(l.price - 96) < 0.6)).toBe(true);
  });

  it('clusters nearby swings into a single high-touch zone', () => {
    const swings = findSwings(series, 2);
    const zones = buildZones(swings, { tolerance: 1, buffer: 0.2, timeframe: 900 });
    const resistance = zones.find((z) => z.kind === 'resistance');
    const support = zones.find((z) => z.kind === 'support');
    expect(resistance).toBeDefined();
    expect(support).toBeDefined();
    // Two swing highs near 106 should merge, not produce two zones.
    expect(resistance!.touches).toBeGreaterThanOrEqual(2);
    expect(resistance!.high).toBeGreaterThan(resistance!.price);
    expect(resistance!.low).toBeLessThan(resistance!.price);
  });

  it('detects swings at the trailing edge of the series', () => {
    // The most recent low must not be invisible just because no bars follow it.
    const closing = [100, 103, 105, 101, 97, 100, 104, 105, 100, 99, 100];
    const flatBars = closing.map((c, i) => bar(i, c, c, c, c));
    const swings = findSwings(flatBars, 2);
    expect(swings.some((s) => s.kind === 'low' && s.time === 9)).toBe(true);
    expect(swings.some((s) => s.kind === 'high' && s.time === 7)).toBe(true);
  });

  it('can be restricted to confirmed interior swings', () => {
    const closing = [100, 103, 105, 101, 97, 100, 104, 105, 100, 99, 100];
    const flatBars = closing.map((c, i) => bar(i, c, c, c, c));
    // With a strict window the last `depth` bars cannot qualify: a swing needs
    // two confirming bars on *both* sides, so the newest possible one is at 8.
    const confirmed = findSwings(flatBars, 2, false);
    expect(confirmed.some((s) => s.time === 9)).toBe(false);
    expect(confirmed.some((s) => s.time === 8)).toBe(false);
    // Interior structure is still detected.
    expect(confirmed.some((s) => s.time === 4)).toBe(true);
    expect(confirmed.some((s) => s.time === 7)).toBe(true);
  });

  it('returns no zones for a flat series', () => {
    const flat = Array.from({ length: 12 }, (_, i) => bar(i, 100, 100, 100, 100));
    expect(buildZones(findSwings(flat, 2), { tolerance: 1, buffer: 0.2, timeframe: 900 })).toHaveLength(0);
  });
});

describe('candle series handling', () => {
  it('aggregates ticks into buckets', () => {
    const candles = aggregateTicksToCandles(
      [
        { epoch: 60, quote: 10 },
        { epoch: 61, quote: 12 },
        { epoch: 62, quote: 9 },
        { epoch: 120, quote: 11 },
      ],
      60,
    );
    expect(candles).toHaveLength(2);
    expect(candles[0]).toMatchObject({ time: 60, open: 10, high: 12, low: 9, close: 9 });
    expect(candles[1]).toMatchObject({ time: 120, open: 11, close: 11 });
  });

  it('updates the live bar instead of appending', () => {
    const series = [bar(60, 10, 11, 9, 10)];
    const next = upsertCandle(series, bar(60, 10, 13, 8, 12));
    expect(next).toHaveLength(1);
    expect(next[0].high).toBe(13);
  });

  it('appends a genuinely new bar', () => {
    const series = [bar(60, 10, 11, 9, 10)];
    const next = upsertCandle(series, bar(120, 10, 11, 9, 10));
    expect(next).toHaveLength(2);
    expect(next[1].time).toBe(120);
  });

  it('splices out-of-order bars into the right place', () => {
    const series = [bar(60, 1, 1, 1, 1), bar(180, 1, 1, 1, 1)];
    const next = upsertCandle(series, bar(120, 2, 2, 2, 2));
    expect(next.map((c) => c.time)).toEqual([60, 120, 180]);
  });

  it('caps series growth', () => {
    const series = Array.from({ length: 100 }, (_, i) => bar(i, 1, 1, 1, 1));
    const capped = capSeries(series, 10);
    expect(capped).toHaveLength(10);
    expect(capped[9].time).toBe(99);
  });
});

describe('atr', () => {
  it('returns null when there is not enough data', () => {
    expect(atr([bar(0, 1, 1, 1, 1)], 14)).toBeNull();
  });

  it('computes a positive average true range', () => {
    const series = Array.from({ length: 30 }, (_, i) => bar(i, 100 + i, 102 + i, 99 + i, 101 + i));
    const value = atr(series, 14);
    expect(value).not.toBeNull();
    expect(value!).toBeGreaterThan(0);
  });
});
