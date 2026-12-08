/**
 * history.ts — historical tick retrieval for backtests.
 * ---------------------------------------------------------------------------
 * Accuracy rules that this module exists to guarantee:
 *
 *  1. **No duplicates, no reordering.** Deriv's `ticks_history` pages backwards
 *     via `end`, so pages arrive newest-first. We merge them into a single
 *     ascending series keyed by epoch, which also collapses the one-tick
 *     overlap between pages.
 *
 *  2. **No silent padding.** If the exchange has no ticks for a stretch of time
 *     we do not interpolate anything. A gap in the data shows up as a gap in the
 *     replay, exactly as it does live.
 *
 *  3. **Honest truncation.** If history simply does not reach as far back as
 *     requested we say so instead of pretending the sample covered the window.
 *
 *  4. **Deltas computed once, from the real series.** The first tick's delta is
 *     0 (there is no previous tick *in the window*), which is what the live
 *     terminal also reports on the first tick it receives.
 */
import type { Candle, SymbolCode, Timeframe } from '@/types/market';
import { TIMEFRAMES } from '@/types/market';
import type { BacktestData, BacktestDataSource, BacktestPreset, BacktestRange, ReplayTick } from '@/types/backtest';
import { roundTo, toNumber } from '@/lib/indicators';

/** Deriv caps `count` at 5000 per request. */
const MAX_BATCH = 5000;
/** Hard ceiling on ticks per backtest so a 1-month request cannot hang a phone. */
export const MAX_TICKS = 120_000;
/** Give up after this many empty pages (the exchange has no older history). */
const MAX_EMPTY_PAGES = 2;

export interface FetchHistoryOptions {
  /** Called after each batch so the UI can show real progress. */
  onProgress?: (ticks: number, batches: number, oldestEpoch: number) => void;
  /** Abort mid-flight (e.g. user navigates away). */
  signal?: { aborted: boolean };
  /** Override the tick ceiling (tests use a small one). */
  maxTicks?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface RawBatch {
  times: number[];
  prices: number[];
}

/** Normalise Deriv's `history` payload, tolerating both shapes it can return. */
function parseBatch(res: unknown): RawBatch {
  const body = (res ?? {}) as {
    history?: { times?: unknown[]; prices?: unknown[] };
    candles?: Array<{ epoch?: unknown; close?: unknown }>;
  };
  if (Array.isArray(body.history?.times) && Array.isArray(body.history?.prices)) {
    return {
      times: body.history.times.map((t) => toNumber(t)),
      prices: body.history.prices.map((p) => toNumber(p)),
    };
  }
  // Some endpoints answer `style: candles` even when ticks were requested.
  if (Array.isArray(body.candles)) {
    return {
      times: body.candles.map((c) => toNumber(c.epoch)),
      prices: body.candles.map((c) => toNumber(c.close)),
    };
  }
  return { times: [], prices: [] };
}

/**
 * Fetch every tick between `from` and `to`.
 *
 * Paging strategy: ask for the newest `MAX_BATCH` ticks ending at `to`, then
 * move the cursor back to the oldest tick received and ask again, until the
 * window is covered or the exchange runs out of history.
 */
export async function fetchTickHistory(
  source: BacktestDataSource,
  symbol: SymbolCode,
  range: BacktestRange,
  opts: FetchHistoryOptions = {},
): Promise<{ ticks: ReplayTick[]; batches: number; truncated: boolean; source: 'deriv' | 'simulator' }> {
  const maxTicks = opts.maxTicks ?? MAX_TICKS;
  const byEpoch = new Map<number, number>();
  let cursorEnd = range.to;
  let batches = 0;
  let emptyPages = 0;
  let truncated = false;

  while (byEpoch.size < maxTicks) {
    if (opts.signal?.aborted) break;

    const res = await source.request(
      {
        ticks_history: symbol,
        end: cursorEnd,
        style: 'ticks',
        count: MAX_BATCH,
        adjust_start_time: 1,
      },
      `history:${symbol}:${cursorEnd}`,
    );
    batches += 1;

    const batch = parseBatch(res);
    if (!batch.times.length) {
      emptyPages += 1;
      if (emptyPages >= MAX_EMPTY_PAGES) {
        // No more history exists before this point.
        truncated = cursorEnd > range.from;
        break;
      }
      cursorEnd -= 3600;
      await sleep(10);
      continue;
    }
    emptyPages = 0;

    const before = byEpoch.size;
    let oldest = cursorEnd;
    for (let i = 0; i < batch.times.length; i += 1) {
      const epoch = batch.times[i];
      const price = batch.prices[i];
      if (!epoch || !price) continue;
      if (epoch < oldest) oldest = epoch;
      if (epoch < range.from || epoch > range.to) continue;
      // Page through oldest-last so a ceiling hit keeps the *oldest* ticks,
      // which is the window the operator asked to start from.
      if (byEpoch.size >= maxTicks && !byEpoch.has(epoch)) {
        truncated = true;
        continue;
      }
      byEpoch.set(epoch, price);
    }

    opts.onProgress?.(byEpoch.size, batches, oldest);

    // One batch already reached past the start of the window.
    if (oldest <= range.from) break;
    // A page that moved neither cursor nor result would loop forever.
    if (oldest >= cursorEnd && byEpoch.size === before) {
      truncated = true;
      break;
    }
    cursorEnd = oldest - 1;

    if (byEpoch.size >= maxTicks) {
      truncated = true;
      break;
    }
    // Small pause keeps us a polite client of the public API.
    await sleep(10);
  }

  const epochs = [...byEpoch.keys()].sort((a, b) => a - b);
  let previous: number | null = null;
  const ticks: ReplayTick[] = epochs.map((epoch, index) => {
    const quote = byEpoch.get(epoch)!;
    const change = previous == null ? 0 : roundTo(quote - previous, 4);
    previous = quote;
    return {
      symbol,
      epoch,
      receivedAt: epoch * 1000,
      quote,
      change,
      index,
    };
  });

  return {
    ticks,
    batches,
    truncated: truncated || (ticks.length > 0 && ticks[0].epoch > range.from + 1),
    source: 'deriv',
  };
}

/**
 * Aggregate ticks into candles for a granularity.
 *
 * This is deliberately the same bucket rule the live terminal uses
 * (`floor(epoch / granularity) * granularity`), so a candle drawn here is
 * byte-identical to the candle the terminal would have drawn at that moment.
 */
export function aggregateTicks(ticks: ReplayTick[], granularity: Timeframe): Candle[] {
  const buckets = new Map<number, Candle>();
  for (const tick of ticks) {
    const time = Math.floor(tick.epoch / granularity) * granularity;
    const existing = buckets.get(time);
    if (existing) {
      if (tick.quote > existing.high) existing.high = tick.quote;
      if (tick.quote < existing.low) existing.low = tick.quote;
      existing.close = tick.quote;
    } else {
      buckets.set(time, {
        time,
        open: tick.quote,
        high: tick.quote,
        low: tick.quote,
        close: tick.quote,
      });
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

/** Build the full multi-timeframe candle set a replay needs. */
export function buildCandleSets(ticks: ReplayTick[]): Record<Timeframe, Candle[]> {
  return TIMEFRAMES.reduce(
    (acc, tf) => {
      acc[tf.value] = aggregateTicks(ticks, tf.value);
      return acc;
    },
    {} as Record<Timeframe, Candle[]>,
  );
}

/** Fetch ticks + aggregate everything the replay and the chart need. */
export async function loadBacktestData(
  source: BacktestDataSource,
  symbol: SymbolCode,
  range: BacktestRange,
  opts: FetchHistoryOptions = {},
): Promise<BacktestData> {
  const history = await fetchTickHistory(source, symbol, range, opts);
  return {
    symbol,
    ticks: history.ticks,
    candles: buildCandleSets(history.ticks),
    source: history.source,
    requestedFrom: range.from,
    requestedTo: range.to,
    truncated: history.truncated,
    fetchedAt: Date.now(),
    batches: history.batches,
  };
}

/** Convert a preset into a concrete window ending "now". */
export function rangeForPreset(preset: Exclude<BacktestPreset, 'custom'>, nowMs = Date.now()): BacktestRange {
  const spans: Record<Exclude<BacktestPreset, 'custom'>, number> = {
    '30m': 30 * 60,
    '2h': 2 * 3600,
    '6h': 6 * 3600,
    '1d': 24 * 3600,
    '3d': 3 * 24 * 3600,
    '1w': 7 * 24 * 3600,
    '1M': 30 * 24 * 3600,
  };
  const to = Math.floor(nowMs / 1000);
  return { preset, to, from: to - spans[preset] };
}

/** Human span label, e.g. "6h", "3d". */
export function describeSpan(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${roundTo(seconds / 3600, 1)}h`;
  return `${roundTo(seconds / 86_400, 1)}d`;
}

export type { BacktestPreset };
