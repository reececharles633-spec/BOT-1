// @vitest-environment jsdom
/**
 * BacktestChart.test.tsx
 * ---------------------------------------------------------------------------
 * The chart is the one place a real backtest can crash: Live tick data means
 * ticks per second, so a 1-day run has ~86k equity points and trades that
 * settle in the same second. Lightweight Charts throws on both, and a throw in
 * a chart effect takes the whole results panel down.
 *
 * Rather than mock the library and assert on its calls, these tests run the
 * component against a recording stub and check the *data it hands over*.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

interface Recorder {
  series: Array<{ kind: string; data: unknown[] | null }>;
  markers: Array<Array<{ time: number }>>;
  fitted: number;
  removed: number;
}

const recorder: Recorder = { series: [], markers: [], fitted: 0, removed: 0 };

vi.mock('lightweight-charts', () => {
  const makeSeries = (kind: string) => ({
    setData: (data: unknown[]) => {
      recorder.series.push({ kind, data });
    },
    setMarkers: (markers: Array<{ time: number }>) => {
      recorder.markers.push(markers);
    },
    priceScale: () => ({ applyOptions: () => {} }),
    applyOptions: () => {},
  });
  return {
    ColorType: { Solid: 'solid' },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Dashed: 2 },
    createChart: () => ({
      addCandlestickSeries: () => makeSeries('candles'),
      addAreaSeries: () => makeSeries('equity'),
      addHistogramSeries: () => makeSeries('drawdown'),
      priceScale: () => ({ applyOptions: () => {} }),
      subscribeClick: () => {},
      unsubscribeClick: () => {},
      timeScale: () => ({ fitContent: () => (recorder.fitted += 1) }),
      remove: () => (recorder.removed += 1),
    }),
  };
});

import { BacktestChart } from '@/components/backtest/BacktestChart';
import type { BacktestResult, BacktestTrade } from '@/types/backtest';
import type { Candle } from '@/types/market';

const baseTrade = (over: Partial<BacktestTrade> = {}): BacktestTrade => ({
  contractId: '1',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  payout: 1.4,
  netPnl: 0.9,
  entrySpot: 1000,
  exitSpot: 1010,
  openedAt: 1_700_000_000_000,
  closedAt: 1_700_000_060_000,
  outcome: 'WIN',
  slippagePoints: 0,
  closeReason: 'ok',
  strategyId: 's1',
  simulated: true,
  entryIndex: 1,
  exitIndex: 5,
  commission: 0.01,
  grossPnl: 0.91,
  equityAfter: 1000.9,
  exitReason: 'spike',
  maxAdversePoints: 1,
  maxFavourablePoints: 10,
  ...over,
});

const buildResult = (over: Partial<BacktestResult> = {}): BacktestResult =>
  ({
    id: 'bt',
    ranAt: 0,
    options: {
      symbol: 'BOOM1000',
      range: { preset: '1h', from: 1_700_000_000, to: 1_700_003_600 },
      config: {} as never,
      startingBalance: 1000,
      maxDailyLoss: 0,
      multiplier: 100,
      speed: 'instant',
    },
    data: { source: 'deriv', ticks: 3600, from: 1_700_000_000, to: 1_700_003_600, truncated: false, symbol: 'BOOM1000', batches: 1 },
    trades: [baseTrade()],
    metrics: { trades: 1, netPnl: 0.9 } as never,
    equityCurve: [
      { time: 1_700_000_000, equity: 1000, drawdown: 0 },
      // Same second twice: one point per tick, several ticks per second.
      { time: 1_700_000_001, equity: 1000.2, drawdown: -0.1 },
      { time: 1_700_000_001, equity: 1000.4, drawdown: -0.1 },
      { time: 1_700_000_002, equity: 1000.9, drawdown: 0 },
    ],
    zones: [],
    elapsedMs: 10,
    notes: [],
    ...over,
  }) as BacktestResult;

const candles: Candle[] = [
  { time: 1_700_000_000, open: 1000, high: 1005, low: 999, close: 1004 },
  { time: 1_700_000_060, open: 1004, high: 1012, low: 1003, close: 1010 },
];

beforeEach(() => {
  recorder.series = [];
  recorder.markers = [];
  recorder.fitted = 0;
  recorder.removed = 0;
});

describe('BacktestChart', () => {
  it('renders an equity curve with strictly increasing times', () => {
    render(
      <BacktestChart
        result={buildResult()}
        candles={candles}
        timeframe={60}
        view="equity"
        selectedTrade={null}
        onSelectTrade={() => {}}
      />,
    );

    const equity = recorder.series.find((s) => s.kind === 'equity');
    expect(equity).toBeTruthy();
    const times = (equity!.data as Array<{ time: number }>).map((p) => Number(p.time));
    expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
    expect(times).toHaveLength(3); // duplicate second collapsed
    // The later value for the shared timestamp wins.
    expect((equity!.data as Array<{ value: number }>)[1].value).toBeCloseTo(1000.4);

    const drawdown = recorder.series.find((s) => s.kind === 'drawdown');
    expect(drawdown).toBeTruthy();
    expect((drawdown!.data as unknown[]).length).toBe(3);
  });

  it('draws candles plus entry and exit markers on the price view', () => {
    render(
      <BacktestChart
        result={buildResult()}
        candles={candles}
        timeframe={60}
        view="price"
        selectedTrade={null}
        onSelectTrade={() => {}}
      />,
    );

    const price = recorder.series.find((s) => s.kind === 'candles');
    expect((price!.data as unknown[]).length).toBe(2);

    const markers = recorder.markers.at(-1)!;
    expect(markers).toHaveLength(2); // one entry, one exit
    expect(recorder.fitted).toBeGreaterThan(0);
  });

  it('does not crash when two trades settle in the same second', () => {
    const trades = [
      baseTrade({ contractId: '1', closedAt: 1_700_000_060_000 }),
      baseTrade({ contractId: '2', closedAt: 1_700_000_060_400 }),
    ];
    // Duplicate markers are filtered rather than thrown on.
    expect(() =>
      render(
        <BacktestChart
          result={buildResult({ trades })}
          candles={candles}
          timeframe={60}
          view="price"
          selectedTrade={null}
          onSelectTrade={() => {}}
        />,
      ),
    ).not.toThrow();
    expect(recorder.markers.at(-1)!.length).toBeGreaterThan(0);
  });

  it('survives an empty run (no candles, no equity)', () => {
    expect(() =>
      render(
        <BacktestChart
          result={buildResult({ equityCurve: [], trades: [] })}
          candles={[]}
          timeframe={60}
          view="equity"
          selectedTrade={null}
          onSelectTrade={() => {}}
        />,
      ),
    ).not.toThrow();
  });

  it('tears the chart down when the view changes', () => {
    const { rerender } = render(
      <BacktestChart
        result={buildResult()}
        candles={candles}
        timeframe={60}
        view="equity"
        selectedTrade={null}
        onSelectTrade={() => {}}
      />,
    );
    rerender(
      <BacktestChart
        result={buildResult()}
        candles={candles}
        timeframe={60}
        view="price"
        selectedTrade={null}
        onSelectTrade={() => {}}
      />,
    );
    expect(recorder.removed).toBeGreaterThan(0);
  });
});
