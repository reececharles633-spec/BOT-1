/**
 * BacktestChart — two views over one Lightweight Charts instance:
 *   • "price"  : historical candles with entry/exit markers and SL/TP lines
 *   • "equity" : the equity curve plus a drawdown area underneath
 *
 * The instance is created once per mode and data is pushed with `setData`,
 * because a backtest result is immutable — there is nothing to stream.
 */
import { useEffect, useMemo, useRef } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
  type CandlestickData,
  type LineData,
} from 'lightweight-charts';
import type { BacktestResult, BacktestTrade } from '@/types/backtest';
import type { Candle, Timeframe } from '@/types/market';
import { INSTRUMENTS } from '@/types/market';
import { money } from '@/lib/format';
import { cn } from '@/lib/cn';

export interface BacktestChartProps {
  result: BacktestResult;
  candles: Candle[];
  timeframe: Timeframe;
  view: 'price' | 'equity';
  selectedTrade: BacktestTrade | null;
  onSelectTrade: (trade: BacktestTrade) => void;
}

const BASE_OPTIONS = {
  layout: {
    background: { type: ColorType.Solid, color: 'transparent' },
    textColor: '#64748b',
    fontSize: 10,
    fontFamily: '"JetBrains Mono", ui-monospace, monospace',
  },
  grid: {
    vertLines: { color: 'rgba(42,55,77,0.30)' },
    horzLines: { color: 'rgba(42,55,77,0.30)' },
  },
  rightPriceScale: { borderColor: 'rgba(42,55,77,0.9)', scaleMargins: { top: 0.12, bottom: 0.12 } },
  timeScale: { borderColor: 'rgba(42,55,77,0.9)', timeVisible: true, secondsVisible: false, rightOffset: 4 },
  crosshair: {
    mode: CrosshairMode.Normal,
    vertLine: { color: 'rgba(56,189,248,0.4)', width: 1 as const, style: LineStyle.Dashed, labelBackgroundColor: '#1d2739' },
    horzLine: { color: 'rgba(56,189,248,0.4)', width: 1 as const, style: LineStyle.Dashed, labelBackgroundColor: '#1d2739' },
  },
  autoSize: true,
} as const;

/**
 * Lightweight Charts requires strictly increasing, unique times per series.
 * A tick-level equity curve can repeat a second (and markers certainly can), so
 * everything is squashed to one point per timestamp — last value wins, which is
 * the correct reading for both equity and drawdown.
 */
function dedupeByTime<T extends { time: number }>(points: T[]): T[] {
  const byTime = new Map<number, T>();
  for (const point of points) byTime.set(Number(point.time), point);
  return [...byTime.values()].sort((a, b) => Number(a.time) - Number(b.time));
}

export function BacktestChart({ result, candles, timeframe, view, selectedTrade, onSelectTrade }: BacktestChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const priceSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const equitySeriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const drawdownSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const tradesRef = useRef<BacktestTrade[]>(result.trades);
  tradesRef.current = result.trades;

  const instrument = INSTRUMENTS[result.options.symbol];

  // ── create the chart once per view ────────────────────────────────────────
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, { ...BASE_OPTIONS });
    chartRef.current = chart;

    if (view === 'price') {
      priceSeriesRef.current = chart.addCandlestickSeries({
        upColor: '#22c55e',
        downColor: '#ef4444',
        borderUpColor: '#22c55e',
        borderDownColor: '#ef4444',
        wickUpColor: 'rgba(34,197,94,0.7)',
        wickDownColor: 'rgba(239,68,68,0.7)',
        priceFormat: { type: 'price', precision: instrument.pipSize, minMove: 10 ** -instrument.pipSize },
      });
    } else {
      equitySeriesRef.current = chart.addAreaSeries({
        lineColor: '#38bdf8',
        topColor: 'rgba(56,189,248,0.35)',
        bottomColor: 'rgba(56,189,248,0.02)',
        lineWidth: 2,
        priceLineVisible: false,
      });
      drawdownSeriesRef.current = chart.addHistogramSeries({
        color: 'rgba(239,68,68,0.45)',
        priceScaleId: 'drawdown',
        priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
      });
      chart.priceScale('drawdown').applyOptions({
        scaleMargins: { top: 0.78, bottom: 0 },
        borderVisible: false,
      });
    }

    // Clicking the chart selects the trade nearest that time, so the table and
    // chart stay in sync in both directions.
    const clickHandler = (param: { time?: Time }) => {
      if (param.time == null) return;
      const clicked = Number(param.time);
      let best: BacktestTrade | null = null;
      let bestDistance = Infinity;
      for (const trade of tradesRef.current) {
        const distance = Math.abs(Math.floor(trade.closedAt / 1000) - clicked);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = trade;
        }
      }
      if (best && bestDistance < 3600) onSelectTrade(best);
    };
    chart.subscribeClick(clickHandler);

    return () => {
      chart.unsubscribeClick(clickHandler);
      chart.remove();
      chartRef.current = null;
      priceSeriesRef.current = null;
      equitySeriesRef.current = null;
      drawdownSeriesRef.current = null;
    };
  }, [view, instrument.pipSize, onSelectTrade]);

  // ── price view data ───────────────────────────────────────────────────────
  useEffect(() => {
    const series = priceSeriesRef.current;
    const chart = chartRef.current;
    if (view !== 'price' || !series || !chart) return;

    const data: CandlestickData[] = candles.map((c) => ({
      time: c.time as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(data);

    const markers: SeriesMarker<Time>[] = [];
    for (const trade of result.trades) {
      const isBuy = trade.direction === 'BUY';
      const win = trade.netPnl >= 0;
      markers.push({
        time: Math.floor(trade.openedAt / 1000) as UTCTimestamp,
        position: isBuy ? 'belowBar' : 'aboveBar',
        color: isBuy ? '#22c55e' : '#ef4444',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        text: `${isBuy ? 'BUY' : 'SELL'} ${trade.stake.toFixed(2)}`,
      });
      markers.push({
        time: Math.floor(trade.closedAt / 1000) as UTCTimestamp,
        position: isBuy ? 'aboveBar' : 'belowBar',
        color: win ? '#22c55e' : '#ef4444',
        shape: 'circle',
        text: `${win ? '+' : ''}${trade.netPnl.toFixed(2)}`,
      });
    }
    // One marker per timestamp per direction: two contracts settling in the same
    // second must not blow up the whole marker list.
    const seenMarkers = new Set<string>();
    const uniqueMarkers = markers
      .sort((a, b) => (a.time as number) - (b.time as number))
      .filter((marker) => {
        const key = `${marker.time}|${marker.position}|${marker.shape}|${marker.text}`;
        if (seenMarkers.has(key)) return false;
        seenMarkers.add(key);
        return true;
      });
    series.setMarkers(uniqueMarkers);

    if (selectedTrade) {
      series.priceScale().applyOptions({ autoScale: true });
    }
    chart.timeScale().fitContent();
    void timeframe;
  }, [view, candles, result.trades, selectedTrade, timeframe]);

  // ── equity view data ──────────────────────────────────────────────────────
  useEffect(() => {
    const chart = chartRef.current;
    const equity = equitySeriesRef.current;
    const drawdown = drawdownSeriesRef.current;
    if (view !== 'equity' || !chart || !equity || !drawdown) return;

    const equityData: LineData[] = dedupeByTime(
      result.equityCurve.map((p) => ({ time: p.time as UTCTimestamp, value: p.equity })),
    );
    equity.setData(equityData);

    drawdown.setData(
      dedupeByTime(
        result.equityCurve.map((p) => ({
          time: p.time as UTCTimestamp,
          value: p.drawdown,
          color: p.drawdown < 0 ? 'rgba(239,68,68,0.5)' : 'rgba(34,197,94,0.35)',
        })),
      ),
    );

    chart.timeScale().fitContent();
  }, [view, result.equityCurve]);

  const summary = useMemo(() => {
    const m = result.metrics;
    return `${result.data.symbol} · ${result.data.ticks.toLocaleString()} ticks · ${m.trades} trades · net ${money(m.netPnl, 'USD')}`;
  }, [result]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={containerRef} className="min-h-0 flex-1 grid-lines" />
      <div
        className={cn(
          'pointer-events-none absolute left-2 top-2 rounded border border-terminal-700/80 bg-terminal-950/85 px-2 py-1 text-[10px] text-slate-400',
        )}
      >
        {summary}
      </div>
    </div>
  );
}
