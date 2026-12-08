/**
 * Chart.tsx — TradingView Lightweight Charts v4 integration.
 * ---------------------------------------------------------------------------
 * Design notes
 *  • The chart instance is created once and never re-created on ticks. Ticks
 *    only push `series.update()` calls, which is what keeps the paint cheap.
 *  • Price lines (SL/TP) are reconciled by identity so we never leak series
 *    primitives when positions change.
 *  • Entry markers are drawn from the closed-trade + open-position ledger.
 */
import { useEffect, useMemo, useRef } from 'react';
import {
  createChart,
  ColorType,
  CrosshairMode,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type CandlestickData,
  type UTCTimestamp,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import type { Candle, SymbolCode, Timeframe, Tick } from '@/types/market';
import { INSTRUMENTS, TIMEFRAMES } from '@/types/market';
import type { ClosedTrade, OpenPosition } from '@/types/trading';
import { price as fmtPrice, signedNumber } from '@/lib/format';
import { useWorkstation } from '@/store/useWorkstation';
import { cn } from '@/lib/cn';

interface ChartProps {
  symbol: SymbolCode;
  timeframe: Timeframe;
  candles: Candle[];
  positions: OpenPosition[];
  closedTrades: ClosedTrade[];
  lastTick: Tick | null;
  tickRatePerMin: number;
  onSymbolChange: (symbol: SymbolCode) => void;
  onTimeframeChange: (tf: Timeframe) => void;
}

/** Track price lines we own so they can be removed deterministically. */
type PriceLineEntry = { line: IPriceLine; key: string };

export function Chart({ symbol, timeframe, candles, positions, closedTrades, onSymbolChange, onTimeframeChange }: ChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const priceLinesRef = useRef<PriceLineEntry[]>([]);
  const lastSymbolRef = useRef<string>('');
  const lastDataLengthRef = useRef(0);
  // Select individual fields. Calling `useWorkstation()` bare subscribes the
  // chart to every store mutation, including 400 log entries and per-tick
  // position writes — that was the main source of jank while price streamed in.
  const lastTick = useWorkstation((s) => s.lastTick);
  const tickRatePerMin = useWorkstation((s) => s.tickRatePerMin);
  const strategySide = useWorkstation((s) => s.strategyConfig.direction);

  const instrument = INSTRUMENTS[symbol];
  const strategyDirection: 'BUY' | 'SELL' =
    strategySide === 'buy' ? 'BUY' : strategySide === 'sell' ? 'SELL' : instrument.kind === 'boom' ? 'BUY' : 'SELL';

  // ── create chart once ────────────────────────────────────────────────────
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#64748b',
        fontSize: 11,
        fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      },
      grid: {
        vertLines: { color: 'rgba(42,55,77,0.35)' },
        horzLines: { color: 'rgba(42,55,77,0.35)' },
      },
      rightPriceScale: {
        borderColor: 'rgba(42,55,77,0.9)',
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: 'rgba(42,55,77,0.9)',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        barSpacing: 7,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: 'rgba(56,189,248,0.4)', width: 1, style: 3, labelBackgroundColor: '#1d2739' },
        horzLine: { color: 'rgba(56,189,248,0.4)', width: 1, style: 3, labelBackgroundColor: '#1d2739' },
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
      autoSize: true,
    });

    const series = chart.addCandlestickSeries({
      upColor: '#22c55e',
      downColor: '#ef4444',
      borderUpColor: '#22c55e',
      borderDownColor: '#ef4444',
      wickUpColor: 'rgba(34,197,94,0.7)',
      wickDownColor: 'rgba(239,68,68,0.7)',
      priceLineColor: '#38bdf8',
      priceLineStyle: 2,
      priceFormat: { type: 'price', precision: instrument.pipSize, minMove: 10 ** -instrument.pipSize },
    });

    chartRef.current = chart;
    seriesRef.current = series;

    // `autoSize` already tracks the container; this only re-fits the time axis
    // when the box genuinely changes size (e.g. rotate to landscape).
    let lastWidth = container.clientWidth;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      const width = Math.round(box.width);
      const height = Math.round(box.height);
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      chart.timeScale().applyOptions({ barSpacing: Math.max(4, Math.min(12, width / 80)) });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      priceLinesRef.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── swap precision when the instrument changes ───────────────────────────
  useEffect(() => {
    seriesRef.current?.applyOptions({
      priceFormat: { type: 'price', precision: instrument.pipSize, minMove: 10 ** -instrument.pipSize },
    });
  }, [instrument.pipSize]);

  // ── paint candle data ────────────────────────────────────────────────────
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const data: CandlestickData[] = candles.map((c) => ({
      time: c.time as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));

    if (lastSymbolRef.current !== symbol) {
      // New instrument: full reset, then fit the view.
      series.setData(data);
      lastSymbolRef.current = symbol;
      lastDataLengthRef.current = data.length;
      if (data.length) chartRef.current?.timeScale().fitContent();
      return;
    }

    // Incremental path: update the last bar and append anything new.
    if (data.length === lastDataLengthRef.current) {
      const last = data[data.length - 1];
      if (last) series.update(last);
    } else if (data.length > lastDataLengthRef.current) {
      series.setData(data);
      lastDataLengthRef.current = data.length;
      chartRef.current?.timeScale().scrollToRealTime();
    } else {
      // Series was reset (symbol switch handled above, but timeframes reload).
      series.setData(data);
      lastDataLengthRef.current = data.length;
      if (data.length) chartRef.current?.timeScale().fitContent();
    }
  }, [candles, symbol]);

  // ── entry markers from the ledger ────────────────────────────────────────
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const markers: SeriesMarker<Time>[] = [];

    for (const trade of closedTrades) {
      if (trade.symbol !== symbol) continue;
      const isBuy = trade.direction === 'BUY';
      markers.push({
        time: Math.floor(trade.openedAt / 1000) as UTCTimestamp,
        position: isBuy ? 'belowBar' : 'aboveBar',
        color: isBuy ? '#22c55e' : '#ef4444',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        text: `IN ${trade.stake.toFixed(2)}`,
      });
      markers.push({
        time: Math.floor(trade.closedAt / 1000) as UTCTimestamp,
        position: isBuy ? 'aboveBar' : 'belowBar',
        color: trade.netPnl >= 0 ? '#22c55e' : '#ef4444',
        shape: 'circle',
        text: `${trade.netPnl >= 0 ? '+' : ''}${trade.netPnl.toFixed(2)}`,
      });
    }

    for (const position of positions) {
      if (position.symbol !== symbol) continue;
      markers.push({
        time: Math.floor(position.boughtAt / 1000) as UTCTimestamp,
        position: position.direction === 'BUY' ? 'belowBar' : 'aboveBar',
        color: '#38bdf8',
        shape: position.direction === 'BUY' ? 'arrowUp' : 'arrowDown',
        text: `OPEN ${position.direction}`,
      });
    }

    markers.sort((a, b) => (a.time as number) - (b.time as number));
    try {
      series.setMarkers(markers);
    } catch {
      // Lightweight charts throws on out-of-order markers; ignore and retry later.
    }
  }, [closedTrades, positions, symbol]);

  // ── SL / TP / entry price lines ──────────────────────────────────────────
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    // Remove all previously owned lines first.
    for (const entry of priceLinesRef.current) {
      try {
        series.removePriceLine(entry.line);
      } catch {
        /* series replaced */
      }
    }
    priceLinesRef.current = [];

    for (const position of positions) {
      if (position.symbol !== symbol) continue;

      const line = (value: number, color: string, title: string, style: 2 | 0) => {
        const created = series.createPriceLine({
          price: value,
          color,
          lineWidth: 1,
          lineStyle: style,
          axisLabelVisible: true,
          title,
        });
        priceLinesRef.current.push({ line: created, key: `${position.contractId}:${title}` });
      };

      line(position.entrySpot, '#38bdf8', `ENTRY ${position.direction}`, 2);

      if (position.stopLoss != null && position.stopLoss > 0) {
        line(position.stopLoss, '#ef4444', `SL ${position.stopLoss.toFixed(2)}`, 2);
      }
      if (position.takeProfit != null && position.takeProfit > 0) {
        line(position.takeProfit, '#22c55e', `TP ${position.takeProfit.toFixed(2)}`, 2);
      }
      if (position.hardStopPrice != null && position.hardStopPrice !== position.stopLoss) {
        line(position.hardStopPrice, '#f97316', 'HARD STOP', 2);
      }
    }
  }, [positions, symbol]);

  const openForSymbol = positions.filter((p) => p.symbol === symbol);
  const livePnl = openForSymbol.reduce((acc, p) => acc + p.profit, 0);

  const stats = useMemo(() => {
    const watched = candles.slice(-100);
    if (!watched.length) return null;
    const first = watched[0];
    const last = watched[watched.length - 1];
    return {
      open: first.open,
      high: Math.max(...watched.map((c) => c.high)),
      low: Math.min(...watched.map((c) => c.low)),
      change: last.close - first.open,
      changePct: ((last.close - first.open) / first.open) * 100,
    };
  }, [candles]);

  // Prime the first timeframe list once data arrives.
  useEffect(() => {
    if (candles.length && lastDataLengthRef.current === 0) {
      chartRef.current?.timeScale().fitContent();
    }
  }, [candles.length]);

  return (
    <section className="panel relative h-[52vh] overflow-hidden max-lg:min-h-[320px] lg:h-auto">
      {/* toolbar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-terminal-700/70 px-3 py-2">
        <div className="flex items-center gap-2">
          <select
            aria-label="Asset"
            value={symbol}
            onChange={(e) => onSymbolChange(e.target.value as SymbolCode)}
            className="h-7 cursor-pointer rounded border border-terminal-600 bg-terminal-850 px-2 text-xs font-semibold text-slate-100 focus:border-accent/60 focus:outline-none"
          >
            {Object.values(INSTRUMENTS).map((i) => (
              <option key={i.symbol} value={i.symbol}>
                {i.label}
              </option>
            ))}
          </select>

          <span
            className={cn(
              'chip',
              strategyDirection === 'BUY' ? 'border-bull/40 bg-bull/10 text-bull' : 'border-bear/40 bg-bear/10 text-bear',
            )}
            title={`Strategy 1 is set to ${strategyDirection}. ${instrument.kind === 'boom' ? 'Boom' : 'Crash'} spikes ${instrument.kind === 'boom' ? 'up' : 'down'}.`}
          >
            {instrument.kind === 'boom' ? 'BOOM' : 'CRASH'} · {strategyDirection}
            {strategyDirection !== (instrument.kind === 'boom' ? 'BUY' : 'SELL') ? ' (fade)' : ''}
          </span>

          <div className="flex overflow-hidden rounded border border-terminal-600">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf.value}
                onClick={() => onTimeframeChange(tf.value)}
                className={cn(
                  'h-7 px-2.5 text-[11px] font-semibold transition-colors',
                  timeframe === tf.value
                    ? 'bg-accent/20 text-accent'
                    : 'text-slate-400 hover:bg-terminal-750 hover:text-slate-200',
                )}
                aria-pressed={timeframe === tf.value}
              >
                {tf.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <TickerReadout label="Open" value={stats ? fmtPrice(stats.open, instrument.pipSize) : '—'} />
          <TickerReadout label="High" value={stats ? fmtPrice(stats.high, instrument.pipSize) : '—'} className="text-bull/90" />
          <TickerReadout label="Low" value={stats ? fmtPrice(stats.low, instrument.pipSize) : '—'} className="text-bear/90" />
          <TickerReadout
            label="Δ100"
            value={stats ? signedNumber(stats.change, instrument.pipSize) : '—'}
            className={stats && stats.change >= 0 ? 'text-bull' : 'text-bear'}
          />
        </div>
      </header>

      {/* price strip */}
      <div className="flex items-center justify-between border-b border-terminal-700/50 bg-terminal-950/40 px-3 py-1.5">
        <div className="flex items-baseline gap-2">
          <span className="text-[10px] uppercase tracking-wider text-slate-500">Last</span>
          <span
            className={cn(
              'numeric text-lg font-semibold leading-none transition-colors',
              lastTick && lastTick.change > 0 ? 'text-bull' : lastTick && lastTick.change < 0 ? 'text-bear' : 'text-slate-100',
            )}
          >
            {lastTick ? fmtPrice(lastTick.quote, instrument.pipSize) : '—'}
          </span>
          {lastTick ? (
            <span className={cn('numeric text-[11px]', lastTick.change >= 0 ? 'text-bull' : 'text-bear')}>
              {signedNumber(lastTick.change, instrument.pipSize)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-3 text-[10px] text-slate-500">
          <span>
            <span className="text-slate-600">ticks/min</span> <span className="numeric text-slate-300">{tickRatePerMin}</span>
          </span>
          {openForSymbol.length ? (
            <span>
              <span className="text-slate-600">open P/L</span>{' '}
              <span className={cn('numeric font-semibold', livePnl >= 0 ? 'text-bull' : 'text-bear')}>
                {signedNumber(livePnl)}
              </span>
            </span>
          ) : null}
        </div>
      </div>

      <div ref={containerRef} className="min-h-0 flex-1 grid-lines" />

      {!candles.length ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="rounded-lg border border-terminal-700 bg-terminal-900/90 px-4 py-3 text-center text-xs text-slate-400">
            Waiting for candle history…
            <div className="mt-1 text-[10px] text-slate-500">Subscribed to {instrument.label}</div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TickerReadout({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <span className="flex flex-col items-end leading-none">
      <span className="text-[9px] uppercase tracking-wider text-slate-600">{label}</span>
      <span className={cn('numeric text-[11px] text-slate-300', className)}>{value}</span>
    </span>
  );
}
