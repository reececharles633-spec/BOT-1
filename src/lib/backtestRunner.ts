/**
 * backtestRunner.ts — orchestration between the UI, the history fetcher and the
 * replay engine.
 *
 * Kept out of the React layer so it is testable and so the store stays a plain
 * state container. The runner:
 *   1. resolves the requested window,
 *   2. fetches ticks (with a warm-up tail before the window when possible),
 *   3. replays them through the real strategy,
 *   4. reports progress and honours cancellation between phases.
 */
import type { BacktestOptions, BacktestProgress, BacktestResult } from '@/types/backtest';
import { buildCandleSets, fetchTickHistory } from '@/lib/history';
import { runBacktest } from '@/lib/backtest';
import type { BacktestDataSource } from '@/types/backtest';

/** Warm-up history prepended so structure exists on the first replayed tick. */
const WARMUP_SECONDS = 4 * 3600;

export interface RunBacktestOptions {
  source: BacktestDataSource;
  options: BacktestOptions;
  onProgress?: (progress: BacktestProgress) => void;
  /** Polled between phases; returning true aborts the run. */
  shouldCancel?: () => boolean;
  /** Where to surface strategy logs (defaults to nothing). */
  log?: (level: string, message: string) => void;
}

export async function runBacktestFlow({
  source,
  options,
  onProgress,
  shouldCancel,
  log,
}: RunBacktestOptions): Promise<BacktestResult> {
  const emit = (p: BacktestProgress) => onProgress?.(p);
  const cancelled = () => shouldCancel?.() ?? false;

  emit({ phase: 'fetching', progress: 0.02, message: 'Requesting tick history from Deriv…' });

  // Fetch a little extra before the window so the strategy starts warm. The
  // engine treats anything before `range.from` as warm-up and never trades it.
  const fetchFrom = Math.max(0, options.range.from - WARMUP_SECONDS);
  const history = await fetchTickHistory(
    source,
    options.symbol,
    { preset: 'custom', from: fetchFrom, to: options.range.to },
    {
      signal: { get aborted() { return cancelled(); } } as { aborted: boolean },
      onProgress: (ticks, batches) =>
        emit({
          phase: 'fetching',
          progress: 0.02 + Math.min(0.33, (ticks / 60_000) * 0.33),
          message: `${ticks.toLocaleString()} ticks downloaded (${batches} request${batches === 1 ? '' : 's'})…`,
          ticksSoFar: ticks,
        }),
    },
  );

  if (cancelled()) throw new Error('Cancelled.');

  if (!history.ticks.length) {
    return runBacktest(
      {
        symbol: options.symbol,
        ticks: [],
        candles: { 60: [], 300: [], 900: [] },
        source: history.source,
        requestedFrom: options.range.from,
        requestedTo: options.range.to,
        truncated: history.truncated,
        fetchedAt: Date.now(),
        batches: history.batches,
      },
      options,
      { onProgress: emit, log },
    );
  }

  emit({
    phase: 'aggregating',
    progress: 0.4,
    message: `Aggregating ${history.ticks.length.toLocaleString()} ticks into M1/M5/M15…`,
  });
  const candles = buildCandleSets(history.ticks);

  const data = {
    symbol: options.symbol,
    ticks: history.ticks,
    candles,
    source: history.source,
    requestedFrom: options.range.from,
    requestedTo: options.range.to,
    truncated: history.truncated,
    fetchedAt: Date.now(),
    batches: history.batches,
  };

  if (cancelled()) throw new Error('Cancelled.');

  // Replays with real-time pacing need to yield to the event loop so the UI can
  // paint. `instant` and `fast` differ only in how often we let that happen.
  const result = await runBacktest(data, options, {
    log,
    onProgress: (p) =>
      emit({
        ...p,
        // Map engine progress (0..1) into the 0.4..1 band.
        progress: 0.4 + p.progress * 0.6,
      }),
  });

  return result;
}
