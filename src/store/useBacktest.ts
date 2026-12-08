/**
 * useBacktest — state for the backtest workspace.
 *
 * Deliberately separate from the live workstation store: a backtest is a
 * research action and must never mutate the trading ledger, the risk limits or
 * anything the live strategy is holding. The only thing it reads from the live
 * store is the strategy configuration, so what you test is what you trade.
 */
import { create } from 'zustand';
import type {
  BacktestData,
  BacktestOptions,
  BacktestPreset,
  BacktestProgress,
  BacktestRange,
  BacktestResult,
} from '@/types/backtest';
import { rangeForPreset } from '@/lib/history';
import { useWorkstation } from '@/store/useWorkstation';

const HISTORY_KEY = 'backtest:history';
const MAX_HISTORY = 8;

export interface BacktestState {
  // ── inputs ───────────────────────────────────────────────────────────────
  preset: BacktestPreset;
  customFrom: string; // datetime-local value
  customTo: string;
  startingBalance: number;
  maxDailyLoss: number;
  multiplier: number;
  speed: 'instant' | 'fast' | 'realtime';

  // ── run state ────────────────────────────────────────────────────────────
  running: boolean;
  phase: BacktestProgress['phase'] | 'idle';
  progress: number;
  progressMessage: string;
  error: string | null;
  data: BacktestData | null;
  result: BacktestResult | null;
  history: BacktestResult[];
  cancelRequested: boolean;

  // ── actions ──────────────────────────────────────────────────────────────
  setPreset: (preset: BacktestPreset) => void;
  setCustomRange: (from: string, to: string) => void;
  setStartingBalance: (value: number) => void;
  setMaxDailyLoss: (value: number) => void;
  setMultiplier: (value: number) => void;
  setSpeed: (speed: BacktestState['speed']) => void;
  begin: () => void;
  setProgress: (progress: BacktestProgress) => void;
  setError: (message: string | null) => void;
  setData: (data: BacktestData | null) => void;
  complete: (result: BacktestResult) => void;
  cancel: () => void;
  reset: () => void;
  resolveRange: (nowMs?: number) => BacktestRange;
  toOptions: (config: BacktestOptions['config']) => BacktestOptions;
}

function loadHistory(): BacktestResult[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BacktestResult[];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

function saveHistory(results: BacktestResult[]): void {
  try {
    // Keep the payload small enough for localStorage: drop the tick-level data
    // and cap the trade list, which is everything the history list renders.
    const slim = results.slice(0, MAX_HISTORY).map((r) => ({
      ...r,
      trades: r.trades.slice(0, 200),
      equityCurve: r.equityCurve.slice(0, 400),
      zones: [],
      // Tick arrays are tens of thousands of points — the single biggest thing
      // that would blow the quota. Restored runs simply redraw the equity view.
      ticks: undefined,
    }));
    localStorage.setItem(HISTORY_KEY, JSON.stringify(slim));
  } catch {
    /* quota — history is a convenience, never a source of truth */
  }
}

const isoLocal = (epochSeconds: number): string => {
  const d = new Date(epochSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const defaultRange = rangeForPreset('6h');

/** Live account balance when known, else a neutral $1,000 research book. */
function defaultStartingBalance(): number {
  const balance = useWorkstation.getState().balance;
  return balance > 0 ? Math.round(balance * 100) / 100 : 1000;
}

/** The live daily-loss cap; 0 disables the check, as it does in the engine. */
function defaultDailyLossCap(): number {
  return useWorkstation.getState().risk?.maxDailyLoss ?? 0;
}

export const useBacktest = create<BacktestState>((set, get) => ({
  preset: '6h',
  customFrom: isoLocal(defaultRange.from),
  customTo: isoLocal(defaultRange.to),
  // Defaults mirror the live risk limits and account size so an untouched page
  // tests the same book that is actually trading, not a hypothetical one.
  startingBalance: defaultStartingBalance(),
  maxDailyLoss: defaultDailyLossCap(),
  multiplier: 100,
  speed: 'instant',

  running: false,
  phase: 'idle',
  progress: 0,
  progressMessage: 'Ready.',
  error: null,
  data: null,
  result: null,
  history: loadHistory(),
  cancelRequested: false,

  setPreset: (preset) => set({ preset }),
  setCustomRange: (customFrom, customTo) => set({ customFrom, customTo, preset: 'custom' }),
  setStartingBalance: (startingBalance) => set({ startingBalance }),
  setMaxDailyLoss: (maxDailyLoss) => set({ maxDailyLoss }),
  setMultiplier: (multiplier) => set({ multiplier }),
  setSpeed: (speed) => set({ speed }),

  begin: () =>
    set({
      running: true,
      phase: 'fetching',
      progress: 0,
      progressMessage: 'Fetching tick history…',
      error: null,
      cancelRequested: false,
      result: null,
    }),

  setProgress: (p) => set({ phase: p.phase, progress: p.progress, progressMessage: p.message }),
  setError: (error) => set({ error, running: false, phase: 'idle' }),
  setData: (data) => set({ data }),

  complete: (result) => {
    const history = [result, ...get().history].slice(0, MAX_HISTORY);
    saveHistory(history);
    set({
      result,
      history,
      running: false,
      phase: 'done',
      progress: 1,
      progressMessage: `${result.trades.length} trades · ${result.metrics.netPnl >= 0 ? '+' : ''}${result.metrics.netPnl.toFixed(2)} net`,
    });
  },

  cancel: () => set({ cancelRequested: true, progressMessage: 'Cancelling…' }),
  reset: () =>
    set({ running: false, phase: 'idle', progress: 0, progressMessage: 'Ready.', error: null, data: null }),

  resolveRange: (nowMs = Date.now()) => {
    const { preset, customFrom, customTo } = get();
    if (preset !== 'custom') return rangeForPreset(preset, nowMs);
    const from = Math.floor(new Date(customFrom).getTime() / 1000);
    const to = Math.floor(new Date(customTo).getTime() / 1000);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      // Fall back to the last hour rather than sending nonsense upstream.
      return rangeForPreset('6h', nowMs);
    }
    return { preset: 'custom', from, to };
  },

  toOptions: (config) => {
    const state = get();
    return {
      symbol: config.symbol,
      range: state.resolveRange(),
      config,
      startingBalance: state.startingBalance,
      maxDailyLoss: state.maxDailyLoss,
      multiplier: state.multiplier,
      speed: state.speed,
    };
  },
}));

export { isoLocal };
