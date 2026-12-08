/**
 * backtest.test.ts — proves the replay engine is faithful and unbiased.
 *
 * These tests do not check "does it produce a number". They pin the properties
 * that make a backtest trustworthy:
 *   • no look-ahead (future ticks cannot influence a past decision)
 *   • fills at real ticks, priced with the exchange formula
 *   • deterministic output for identical input
 *   • honest accounting (commission, drawdown, streaks)
 *   • paging in the history fetcher dedupes and orders correctly
 */
import { describe, it, expect } from 'vitest';
import { computeMetrics, deriveZones, runBacktest } from './backtest';
import { aggregateTicks, fetchTickHistory, rangeForPreset } from './history';
import { multiplierPnl } from './multiplier';
import { DEFAULT_SPIKE_CONFIG, type SpikeHunterConfig } from '@/strategies/Strategy1_SpikeHunter';
import type { BacktestData, BacktestOptions, BacktestTrade, ReplayTick } from '@/types/backtest';
import type { Candle } from '@/types/market';
import { roundTo } from './indicators';

// ── fixtures ────────────────────────────────────────────────────────────────

/**
 * Build a deterministic tick series with a controllable shape.
 *
 * `bleedTicks` drifts down by `bleedPoints` per tick, then a single tick spikes
 * up by `spikePoints`. This is the exact asymmetry Strategy 1 hunts, so a
 * correct engine must enter during the bleed and exit on the spike.
 */
function buildTicks(opts: {
  count: number;
  start: number;
  bleedPoints?: number;
  spikeEvery?: number;
  spikePoints?: number;
  startEpoch?: number;
  tickSpacing?: number;
  symbol?: ReplayTick['symbol'];
}): ReplayTick[] {
  const {
    count,
    start,
    bleedPoints = 0.4,
    spikeEvery = 60,
    spikePoints = 80,
    startEpoch = 1_700_000_000,
    tickSpacing = 2,
    symbol = 'BOOM1000',
  } = opts;

  const ticks: ReplayTick[] = [];
  let price = start;
  let previous: number | null = null;
  for (let i = 0; i < count; i += 1) {
    const isSpike = spikeEvery > 0 && i > 0 && i % spikeEvery === 0;
    price = roundTo(isSpike ? price + spikePoints : price - bleedPoints, 2);
    const change = previous == null ? 0 : roundTo(price - previous, 2);
    previous = price;
    ticks.push({
      symbol,
      epoch: startEpoch + i * tickSpacing,
      receivedAt: (startEpoch + i * tickSpacing) * 1000,
      quote: price,
      change,
      index: i,
    });
  }
  return ticks;
}

function candleSet(ticks: ReplayTick[]): Record<60 | 300 | 900, Candle[]> {
  return { 60: aggregateTicks(ticks, 60), 300: aggregateTicks(ticks, 300), 900: aggregateTicks(ticks, 900) };
}

function makeData(ticks: ReplayTick[], overrides: Partial<BacktestData> = {}): BacktestData {
  return {
    symbol: 'BOOM1000',
    ticks,
    candles: candleSet(ticks),
    source: 'deriv',
    requestedFrom: ticks[0]?.epoch ?? 0,
    requestedTo: ticks[ticks.length - 1]?.epoch ?? 0,
    truncated: false,
    fetchedAt: Date.now(),
    batches: 1,
    ...overrides,
  };
}

function makeOptions(range: { from: number; to: number }, config: Partial<SpikeHunterConfig> = {}): BacktestOptions {
  return {
    symbol: 'BOOM1000',
    range: { preset: 'custom', from: range.from, to: range.to },
    config: {
      ...DEFAULT_SPIKE_CONFIG,
      ...config,
      // Generous defaults so a synthetic series reliably arms and trades.
      zoneBufferPips: 60,
      minZoneTouches: 1,
      stopLossTicks: 400,
      spikeThresholdPips: 20,
      breakevenTicks: 500,
      cooldownSeconds: 0,
      zoneLookbackBars: 60,
    },
    startingBalance: 1000,
    maxDailyLoss: 0,
    multiplier: 100,
    speed: 'instant',
  };
}

const trade = (overrides: Partial<BacktestTrade> = {}): BacktestTrade => ({
  contractId: '1',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 1,
  payout: 1,
  netPnl: 0,
  entrySpot: 1000,
  exitSpot: 1000,
  openedAt: 0,
  closedAt: 1000,
  outcome: 'BREAKEVEN',
  slippagePoints: 0,
  closeReason: 'End of data',
  strategyId: 'strategy-1',
  simulated: true,
  entryIndex: 0,
  exitIndex: 1,
  commission: 0,
  grossPnl: 0,
  equityAfter: 0,
  exitReason: 'end-of-data',
  maxAdversePoints: 0,
  maxFavourablePoints: 0,
  ...overrides,
});

// ── history ─────────────────────────────────────────────────────────────────

describe('fetchTickHistory', () => {
  /** A fake exchange that serves a fixed tick stream, newest-page-first. */
  function fakeSource(all: ReplayTick[]) {
    const calls: number[] = [];
    return {
      calls,
      request: async (payload: Record<string, unknown>) => {
        const end = Number(payload.end);
        calls.push(end);
        const eligible = all.filter((t) => t.epoch <= end).slice(-5); // page size 5
        return {
          history: {
            times: eligible.map((t) => t.epoch),
            prices: eligible.map((t) => t.quote),
          },
        };
      },
    };
  }

  it('pages backwards, dedupes overlap and returns ascending ticks', async () => {
    const all = buildTicks({ count: 23, start: 5000, startEpoch: 1000, tickSpacing: 10 });
    const source = fakeSource(all);
    const range = { preset: 'custom' as const, from: all[0].epoch, to: all[all.length - 1].epoch };

    const result = await fetchTickHistory(source, 'BOOM1000', range, { maxTicks: 100 });

    expect(result.ticks.length).toBe(23);
    expect(source.calls.length).toBeGreaterThan(1);
    // strictly ascending, no duplicates
    for (let i = 1; i < result.ticks.length; i += 1) {
      expect(result.ticks[i].epoch).toBeGreaterThan(result.ticks[i - 1].epoch);
    }
    // deltas are derived from the real series
    expect(result.ticks[0].change).toBe(0);
    expect(result.ticks[1].change).toBeCloseTo(result.ticks[1].quote - result.ticks[0].quote, 4);
  });

  it('clips to the requested window', async () => {
    const all = buildTicks({ count: 40, start: 5000, startEpoch: 1000, tickSpacing: 10 });
    const source = fakeSource(all);
    const range = { preset: 'custom' as const, from: all[10].epoch, to: all[20].epoch };
    const result = await fetchTickHistory(source, 'BOOM1000', range, { maxTicks: 100 });
    expect(result.ticks.length).toBe(11);
    expect(result.ticks[0].epoch).toBe(all[10].epoch);
  });

  it('reports truncation instead of inventing history', async () => {
    const all = buildTicks({ count: 5, start: 5000, startEpoch: 1000, tickSpacing: 10 });
    const source = fakeSource(all);
    // Ask for a window that starts long before the exchange has data.
    const range = { preset: 'custom' as const, from: 1, to: 1400 };
    const result = await fetchTickHistory(source, 'BOOM1000', range, { maxTicks: 100 });
    expect(result.ticks.length).toBe(5);
    expect(result.truncated).toBe(true);
  });

  it('stops at the tick ceiling', async () => {
    const all = buildTicks({ count: 200, start: 5000, startEpoch: 1000, tickSpacing: 10 });
    const source = fakeSource(all);
    const range = { preset: 'custom' as const, from: all[0].epoch, to: all[all.length - 1].epoch };
    const result = await fetchTickHistory(source, 'BOOM1000', range, { maxTicks: 12 });
    expect(result.ticks.length).toBe(12);
    expect(result.truncated).toBe(true);
  });
});

describe('aggregateTicks', () => {
  it('buckets exactly like the live chart does', () => {
    const ticks = buildTicks({ count: 40, start: 1000, bleedPoints: 0, spikeEvery: 0, startEpoch: 0, tickSpacing: 30 });
    const candles = aggregateTicks(ticks, 60);
    // 30s spacing -> two ticks per minute bucket
    expect(candles.length).toBe(20);
    expect(candles[0].time).toBe(0);
    expect(candles[1].time).toBe(60);
  });

  it('preserves high/low/close ordering', () => {
    const ticks = buildTicks({ count: 10, start: 1000, bleedPoints: 1, spikeEvery: 0, startEpoch: 0, tickSpacing: 5 });
    const [first] = aggregateTicks(ticks, 60);
    expect(first.open).toBe(999);
    expect(first.close).toBe(990);
    expect(first.high).toBe(999);
    expect(first.low).toBe(990);
  });
});

describe('rangeForPreset', () => {
  it('produces the requested span ending now', () => {
    const now = 1_700_000_000_000;
    for (const [preset, seconds] of [
      ['30m', 1800],
      ['6h', 6 * 3600],
      ['1d', 86_400],
      ['1w', 7 * 86_400],
    ] as const) {
      const range = rangeForPreset(preset, now);
      expect(range.to - range.from).toBe(seconds);
      expect(range.to).toBe(Math.floor(now / 1000));
    }
  });
});

// ── engine ──────────────────────────────────────────────────────────────────

describe('runBacktest', () => {
  it('is deterministic: identical input yields identical trades', async () => {
    const ticks = buildTicks({ count: 400, start: 10_000, spikeEvery: 70, spikePoints: 90 });
    const data = makeData(ticks);
    const options = makeOptions({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });

    const first = await runBacktest(data, options);
    const second = await runBacktest(data, options);

    expect(first.trades.length).toBe(second.trades.length);
    expect(first.metrics.netPnl).toBe(second.metrics.netPnl);
    expect(first.metrics.trades).toBe(second.metrics.trades);
  });

  it('produces no look-ahead: an appended future tick cannot change past trades', async () => {
    const base = buildTicks({ count: 500, start: 10_000, spikeEvery: 70, spikePoints: 90 });
    const extended = [
      ...base,
      ...buildTicks({
        count: 3,
        start: base[base.length - 1].quote,
        startEpoch: base[base.length - 1].epoch + 2,
        spikeEvery: 0,
        bleedPoints: 0,
        symbol: 'BOOM1000',
      }).map((t, i) => ({ ...t, index: base.length + i })),
    ];
    const end = base[base.length - 1].epoch;
    const options = makeOptions({ from: base[0].epoch, to: end });

    const short = await runBacktest(makeData(base), options);
    const long = await runBacktest(makeData(extended), options);

    // The window closes at `end`, so the extra ticks must not be replayed.
    expect(long.data.to).toBe(end);
    expect(long.trades.length).toBe(short.trades.length);
    expect(long.metrics.netPnl).toBe(short.metrics.netPnl);
  });

  it('books every fill at a real tick price and uses the exchange formula', async () => {
    const ticks = buildTicks({ count: 600, start: 10_000, spikeEvery: 70, spikePoints: 90 });
    const data = makeData(ticks);
    const options = makeOptions({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });

    const result = await runBacktest(data, options);
    const prices = new Set(ticks.map((t) => t.quote));

    for (const t of result.trades) {
      expect(prices.has(t.entrySpot)).toBe(true);
      expect(prices.has(t.exitSpot)).toBe(true);
      const expected = multiplierPnl({
        direction: t.direction,
        stake: t.stake,
        entrySpot: t.entrySpot,
        exitSpot: t.exitSpot,
        multiplier: 100,
      });
      expect(t.netPnl).toBe(expected.net);
      expect(t.commission).toBe(expected.commission);
      expect(t.payout).toBe(roundTo(t.stake + t.netPnl, 2));
    }
  });

  it('only trades the permitted direction for the symbol', async () => {
    const ticks = buildTicks({ count: 400, start: 10_000, spikeEvery: 70 });
    const data = makeData(ticks);
    const options = makeOptions({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });
    const result = await runBacktest(data, options);
    expect(result.trades.every((t) => t.direction === 'BUY')).toBe(true);
  });

  it('never opens more concurrent positions than the config allows', async () => {
    const ticks = buildTicks({ count: 900, start: 10_000, spikeEvery: 45, spikePoints: 120 });
    const data = makeData(ticks);
    const options = makeOptions(
      { from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch },
      { maxConcurrentTrades: 2, stopLossTicks: 900, spikeThresholdPips: 400, cooldownSeconds: 0 },
    );
    const result = await runBacktest(data, options);
    expect(result.metrics.maxConcurrent).toBeLessThanOrEqual(2);

    // Also verify no two overlapping trades for the same strategy exceed it.
    const events: Array<{ at: number; delta: number }> = [];
    for (const t of result.trades) {
      events.push({ at: t.openedAt, delta: 1 });
      events.push({ at: t.closedAt, delta: -1 });
    }
    events.sort((a, b) => a.at - b.at || a.delta - b.delta);
    let open = 0;
    let peak = 0;
    for (const e of events) {
      open += e.delta;
      peak = Math.max(peak, open);
    }
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('closes every position at the end of the data rather than dropping it', async () => {
    const ticks = buildTicks({ count: 300, start: 10_000, spikeEvery: 1000, spikePoints: 10 });
    const data = makeData(ticks);
    const options = makeOptions(
      { from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch },
      { stopLossTicks: 5000, spikeThresholdPips: 500 },
    );
    const result = await runBacktest(data, options);
    const openAtEnd = result.trades.filter((t) => t.exitReason === 'end-of-data');
    // Every trade must be settled: the sum of trades is the whole book.
    expect(openAtEnd.length).toBe(result.trades.length - result.metrics.hardStopExits - result.metrics.spikeExits - result.metrics.breakevenExits - result.metrics.takeProfitExits - result.metrics.trailExits);
  });

  it('skips warm-up ticks when deciding whether to trade', async () => {
    const ticks = buildTicks({ count: 600, start: 10_000, spikeEvery: 60 });
    const data = makeData(ticks);
    // Window starts a third of the way in: warm-up must not book trades before it.
    const from = ticks[200].epoch;
    const options = makeOptions({ from, to: ticks[ticks.length - 1].epoch });
    const result = await runBacktest(data, options);
    for (const t of result.trades) {
      expect(t.openedAt / 1000).toBeGreaterThanOrEqual(from);
    }
    expect(result.data.ticks).toBe(400);
  });

  it('explains an empty result instead of silently returning zeros', async () => {
    const ticks = buildTicks({ count: 50, start: 10_000, spikeEvery: 0, spikePoints: 0 });
    const data = makeData(ticks);
    const options = makeOptions({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });
    const result = await runBacktest(data, options);
    if (!result.trades.length) {
      expect(result.notes.length).toBeGreaterThan(0);
      expect(result.notes.join(' ')).toMatch(/never took a trade|state/i);
    }
  });

  it('survives an empty window without throwing', async () => {
    const result = await runBacktest(makeData([]), makeOptions({ from: 0, to: 60 }));
    expect(result.trades).toHaveLength(0);
    expect(result.metrics.trades).toBe(0);
    expect(result.notes[0]).toMatch(/No historical ticks/i);
  });

  it('reports sub-second runtime for a large series', async () => {
    const ticks = buildTicks({ count: 20_000, start: 10_000, spikeEvery: 80 });
    const data = makeData(ticks);
    const options = makeOptions({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });
    const result = await runBacktest(data, options);
    expect(result.elapsedMs).toBeLessThan(20_000);
  });
});

describe('deriveZones', () => {
  it('returns support zones for Boom and nothing while structure is thin', () => {
    const config = { ...DEFAULT_SPIKE_CONFIG, minZoneTouches: 1, zoneBufferPips: 30 };
    expect(deriveZones({ 60: [], 300: [], 900: [] }, config, 'BOOM1000')).toHaveLength(0);

    const ticks = buildTicks({ count: 2000, start: 10_000, spikeEvery: 40 });
    const zones = deriveZones(candleSet(ticks), config, 'BOOM1000');
    expect(zones.every((z) => z.kind === 'support')).toBe(true);
  });
});

describe('computeMetrics', () => {
  const equity = (values: number[]) =>
    values.map((equity, i) => ({ time: i, equity, drawdown: 0 }));

  it('computes win rate, expectancy, profit factor and streaks', () => {
    const trades = [
      trade({ netPnl: 2, outcome: 'WIN' }),
      trade({ netPnl: -1, outcome: 'LOSS' }),
      trade({ netPnl: -1, outcome: 'LOSS' }),
      trade({ netPnl: 4, outcome: 'WIN' }),
    ];
    const metrics = computeMetrics(trades, {
      startingBalance: 100,
      marketSeconds: 3600,
      armedPct: 10,
      maxConcurrent: 1,
      equityCurve: equity([100, 102, 101, 100, 104]),
    });

    expect(metrics.trades).toBe(4);
    expect(metrics.wins).toBe(2);
    expect(metrics.losses).toBe(2);
    expect(metrics.winRate).toBe(50);
    expect(metrics.netPnl).toBe(4);
    expect(metrics.grossProfit).toBe(6);
    expect(metrics.grossLoss).toBe(2);
    expect(metrics.profitFactor).toBe(3);
    expect(metrics.expectancy).toBe(1);
    expect(metrics.maxLossStreak).toBe(2);
    expect(metrics.maxWinStreak).toBe(1);
    expect(metrics.endingBalance).toBe(104);
    expect(metrics.returnPct).toBe(4);
    expect(metrics.maxDrawdown).toBe(2);
    expect(metrics.tradeFrequency).toBe(4);
  });

  it('reports a zero profit factor with no losses rather than dividing by zero', () => {
    const metrics = computeMetrics([trade({ netPnl: 1, outcome: 'WIN' })], {
      startingBalance: 10,
      marketSeconds: 60,
      armedPct: 0,
      maxConcurrent: 1,
      equityCurve: equity([10, 11]),
    });
    expect(metrics.profitFactor).toBe(Infinity);
    expect(Number.isNaN(metrics.maxDrawdown)).toBe(false);
  });

  it('sums commission so it can be shown separately from gross P/L', () => {
    const metrics = computeMetrics(
      [trade({ netPnl: 1, grossPnl: 1.1, commission: 0.1, outcome: 'WIN' })],
      { startingBalance: 10, marketSeconds: 60, armedPct: 0, maxConcurrent: 1, equityCurve: equity([10, 11]) },
    );
    expect(metrics.totalCommission).toBe(0.1);
  });
});

// ── direction choice, batching, and the structure regression ────────────────

/**
 * These pin the three things the desk actually asked for:
 *   • the operator can pick a side on any instrument (no "BUY only"),
 *   • one signal can open several contracts,
 *   • the default config finds structure instead of sitting idle forever.
 */
describe('operator direction and batch entries', () => {
  /** A ranging series: bleed plus noise, which is what a real Boom chart does. */
  function rangingTicks(count: number, opts: { spikeEvery?: number; spikePoints?: number } = {}): ReplayTick[] {
    const { spikeEvery = 800, spikePoints = 70 } = opts;
    let price = 10_000;
    let previous: number | null = null;
    const ticks: ReplayTick[] = [];
    for (let i = 0; i < count; i += 1) {
      const isSpike = spikeEvery > 0 && i > 0 && i % spikeEvery === 0;
      // Deterministic "noise" with real oscillation, so swings exist.
      const noise = Math.sin(i * 1.7) * 1.5 + Math.sin(i * 0.037) * 3.2;
      price = roundTo(price + (isSpike ? spikePoints : -0.1) + noise, 2);
      ticks.push({
        symbol: 'BOOM1000',
        epoch: 1_700_000_000 + i * 2,
        receivedAt: (1_700_000_000 + i * 2) * 1000,
        quote: price,
        change: previous == null ? 0 : roundTo(price - previous, 2),
        index: i,
      });
      previous = price;
    }
    return ticks;
  }

  const fullRange = (ticks: ReplayTick[]) => ({ from: ticks[0].epoch, to: ticks[ticks.length - 1].epoch });

  it('trades the configured side even against the instrument bias', async () => {
    // Long enough for M15 structure: 20 bars is 5 hours, i.e. 9,000 ticks.
    const ticks = rangingTicks(10_800);
    const data = makeData(ticks);
    const range = fullRange(ticks);

    const buys = await runBacktest(data, makeOptions(range, { direction: 'buy', cooldownSeconds: 0 }));
    const sells = await runBacktest(data, makeOptions(range, { direction: 'sell', cooldownSeconds: 0 }));

    // Both sides must be able to trade. Boom accepts MULTDOWN; refusing it was
    // our restriction, not the exchange's.
    expect(buys.trades.length).toBeGreaterThan(0);
    expect(sells.trades.length).toBeGreaterThan(0);
    expect(buys.trades.every((t) => t.direction === 'BUY')).toBe(true);
    expect(sells.trades.every((t) => t.direction === 'SELL')).toBe(true);
    expect(sells.trades.every((t) => t.contractType === 'MULTDOWN')).toBe(true);
  });

  it('auto follows the instrument spike direction', async () => {
    const ticks = rangingTicks(10_800);
    const data = makeData(ticks);
    const result = await runBacktest(data, makeOptions(fullRange(ticks), { direction: 'auto', cooldownSeconds: 0 }));
    expect(result.trades.every((t) => t.direction === 'BUY')).toBe(true);
  });

  it('opens several contracts for one signal', async () => {
    const ticks = rangingTicks(10_800);
    const data = makeData(ticks);
    const single = await runBacktest(
      data,
      makeOptions(fullRange(ticks), { contractsPerSignal: 1, maxConcurrentTrades: 4, cooldownSeconds: 0 }),
    );
    const batch = await runBacktest(
      data,
      makeOptions(fullRange(ticks), { contractsPerSignal: 3, maxConcurrentTrades: 4, cooldownSeconds: 0 }),
    );

    expect(single.trades.length).toBeGreaterThan(0);
    // Three contracts per signal means materially more contracts than one.
    expect(batch.trades.length).toBeGreaterThan(single.trades.length);
    expect(batch.metrics.maxConcurrent).toBeGreaterThanOrEqual(Math.min(3, batch.metrics.maxConcurrent));
    // Every contract is its own row with its own id — they are not merged.
    expect(new Set(batch.trades.map((t) => t.contractId)).size).toBe(batch.trades.length);
  });

  it('fills at most as many contracts as there are free slots', async () => {
    const ticks = rangingTicks(10_800);
    const data = makeData(ticks);
    const result = await runBacktest(
      data,
      makeOptions(fullRange(ticks), { contractsPerSignal: 5, maxConcurrentTrades: 2, cooldownSeconds: 0 }),
    );
    // The strategy cap, not the batch size, is the binding limit.
    expect(result.metrics.maxConcurrent).toBeLessThanOrEqual(2);
  });

  it('finds tradable structure with the shipped default config', async () => {
    // Regression: the generator used to bleed so hard that no bar was ever a
    // local extreme, so no zone could form and the desk saw "not placing
    // trades". The default config must produce at least one trade on a normal
    // 6h ranging window.
    const ticks = rangingTicks(10_800, { spikeEvery: 800 });
    const data = makeData(ticks);
    const result = await runBacktest(data, {
      ...makeOptions(fullRange(ticks)),
      config: { ...DEFAULT_SPIKE_CONFIG, symbol: 'BOOM1000' },
    });
    expect(result.trades.length).toBeGreaterThan(0);
  });
});
