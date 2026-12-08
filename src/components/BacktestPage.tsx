/**
 * BacktestPage — full-window research workspace.
 *
 * Left: configuration (range, assets, the *live* strategy config snapshot).
 * Right: results — headline metrics, equity curve, per-trade table, and an
 * analysis breakdown of why trades ended.
 *
 * The run button calls the real engine end to end: history → replay → result.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  CalendarClock,
  LineChart,
  Play,
  RefreshCw,
  Square,
  SlidersHorizontal,
  Table2,
  Target,
} from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import { useBacktest } from '@/store/useBacktest';
import { getSocket } from '@/store/useWorkstation';
import { runBacktestFlow } from '@/lib/backtestRunner';
import { buildCandleSets } from '@/lib/history';
import type { BacktestPreset, BacktestResult, BacktestTrade } from '@/types/backtest';
import type { Timeframe } from '@/types/market';
import { INSTRUMENTS, TIMEFRAMES } from '@/types/market';
import { money, signedMoney, timeOnly, pnlClass } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { NumberField } from '@/components/ui/input';
import { cn } from '@/lib/cn';
import { StatCard, toneForNumber } from '@/components/backtest/StatCard';
import { BacktestChart } from '@/components/backtest/BacktestChart';
import { BacktestTradesTable } from '@/components/backtest/BacktestTradesTable';

const PRESETS: Array<{ value: Exclude<BacktestPreset, 'custom'>; label: string }> = [
  { value: '30m', label: '30m' },
  { value: '2h', label: '2h' },
  { value: '6h', label: '6h' },
  { value: '1d', label: '1d' },
  { value: '3d', label: '3d' },
  { value: '1w', label: '1w' },
  { value: '1M', label: '1M' },
];

type Tab = 'chart' | 'trades' | 'analysis';

export function BacktestPage({ onBackToLive }: { onBackToLive: () => void }) {
  const strategyConfig = useWorkstation((s) => s.strategyConfig);
  const currency = useWorkstation((s) => s.currency);
  const log = useWorkstation((s) => s.log);

  const {
    preset,
    customFrom,
    customTo,
    startingBalance,
    maxDailyLoss,
    multiplier,
    speed,
    running,
    phase,
    progress,
    progressMessage,
    error,
    result,
    history,
    cancelRequested,
    setPreset,
    setCustomRange,
    setStartingBalance,
    setMaxDailyLoss,
    setMultiplier,
    setSpeed,
    begin,
    setProgress,
    setError,
    complete,
    cancel,
    toOptions,
  } = useBacktest();

  const [tab, setTab] = useState<Tab>('chart');
  const [view, setView] = useState<'price' | 'equity'>('equity');
  const [selected, setSelected] = useState<BacktestTrade | null>(null);
  const [timeframe, setTimeframe] = useState<Timeframe>(60);
  const [activeResult, setActiveResult] = useState<BacktestResult | null>(null);
  const cancelRef = useRef<(() => boolean) | null>(null);

  const shown = activeResult ?? result;
  // Replayed ticks live on the result, so the price chart works for both a
  // fresh run and one restored from history.
  const shownTicks = shown?.ticks;

  useEffect(() => {
    // A fresh run replaces whatever the operator was inspecting.
    if (result && result !== activeResult && !running) {
      setActiveResult(result);
      setSelected(null);
    }
  }, [result, activeResult, running]);

  const run = useCallback(async () => {
    const socket = getSocket();
    if (!socket) {
      setError('No transport is connected yet. Give the socket a moment, then retry.');
      return;
    }
    begin();
    setActiveResult(null);
    setSelected(null);
    let cancelled = false;
    cancelRef.current = () => cancelled;

    try {
      const options = toOptions(strategyConfig);
      log('INFO', `Backtest started: ${options.symbol} · ${options.range.preset} · stake ${options.config.stake}`);

      const res = await runBacktestFlow({
        source: socket,
        options,
        onProgress: setProgress,
        shouldCancel: () => useBacktest.getState().cancelRequested,
        log: (level, message) => log(level === 'STRAT1' ? 'STRAT1' : 'INFO', `[BT] ${message}`),
      });

      complete(res);
      setActiveResult(res);
      log(
        'ORDER',
        `Backtest complete: ${res.trades.length} trades, net ${money(res.metrics.netPnl, currency)} over ${res.data.ticks.toLocaleString()} ticks.`,
      );
    } catch (err) {
      const message = (err as Error).message;
      if (message === 'Cancelled.' || useBacktest.getState().cancelRequested) {
        setError(null);
        useBacktest.setState({ running: false, phase: 'idle', progressMessage: 'Cancelled.' });
      } else {
        setError(message);
        log('ERROR', `Backtest failed: ${message}`);
      }
    } finally {
      cancelled = true;
      cancelRef.current = null;
    }
  }, [begin, complete, currency, log, setError, setProgress, strategyConfig, toOptions]);

  const candles = useMemo(() => {
    if (!shownTicks?.length) return [];
    return buildCandleSets(shownTicks)[timeframe];
  }, [shownTicks, timeframe]);

  const instrument = INSTRUMENTS[strategyConfig.symbol];
  const naturalDirection: 'BUY' | 'SELL' = instrument.kind === 'boom' ? 'BUY' : 'SELL';
  // The direction the replay will actually use, including a fade override.
  const testedDirection: 'BUY' | 'SELL' =
    strategyConfig.direction === 'buy'
      ? 'BUY'
      : strategyConfig.direction === 'sell'
        ? 'SELL'
        : naturalDirection;
  const metrics = shown?.metrics;

  return (
    <div className="flex min-h-0 flex-col gap-2 lg:h-full">
      {/* ── toolbar ───────────────────────────────────────────────────────── */}
      <header className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-terminal-700/80 bg-terminal-900/70 px-2.5 py-2">
        <div className="flex items-center gap-2">
          <button
            onClick={onBackToLive}
            className="flex h-7 items-center gap-1 rounded px-2 text-[11px] font-semibold text-slate-400 hover:bg-terminal-800 hover:text-slate-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Live
          </button>
          <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
            <Activity className="h-4 w-4 text-accent" />
            Strategy backtest
          </span>
          <span
            className={cn(
              'chip',
              testedDirection === 'BUY' ? 'border-bull/40 bg-bull/10 text-bull' : 'border-bear/40 bg-bear/10 text-bear',
            )}
          >
            {instrument.label} · {testedDirection}
            {testedDirection !== naturalDirection ? ' (fade)' : ''}
          </span>
          {shown ? (
            <span className="chip border-terminal-600 text-slate-400">
              {shown.data.source === 'deriv' ? 'DERIV HISTORY' : 'SIMULATOR'} · {shown.data.ticks.toLocaleString()} ticks
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {running ? (
            <Button variant="outline" size="sm" onClick={cancel} disabled={cancelRequested}>
              <Square className="h-3 w-3" /> {cancelRequested ? 'Cancelling…' : 'Cancel'}
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => void run()}>
              <Play className="h-3.5 w-3.5" /> Run backtest
            </Button>
          )}
        </div>
      </header>

      <div className="grid min-h-0 flex-1 gap-2 lg:grid-cols-[300px_minmax(0,1fr)] lg:overflow-hidden">
        {/* ── configuration ─────────────────────────────────────────────── */}
        <aside className="panel lg:min-h-0 lg:overflow-y-auto">
          <header className="panel-header sticky top-0 z-20 bg-terminal-900">
            <span className="panel-title">
              <SlidersHorizontal className="h-3.5 w-3.5" /> Test setup
            </span>
            <span className="chip border-terminal-600 text-slate-500">Reads live config</span>
          </header>

          <div className="space-y-3 p-2.5">
            <div>
              <span className="field-label">Range</span>
              <div className="flex flex-wrap gap-1">
                {PRESETS.map((p) => (
                  <button
                    key={p.value}
                    onClick={() => setPreset(p.value)}
                    className={cn(
                      'h-7 min-w-[2.6rem] rounded border text-[11px] font-semibold transition-colors',
                      preset === p.value
                        ? 'border-accent/50 bg-accent/15 text-accent'
                        : 'border-terminal-600 bg-terminal-850 text-slate-400 hover:text-slate-200',
                    )}
                  >
                    {p.label}
                  </button>
                ))}
                <button
                  onClick={() => setPreset('custom')}
                  className={cn(
                    'flex h-7 items-center gap-1 rounded border px-2 text-[11px] font-semibold transition-colors',
                    preset === 'custom'
                      ? 'border-accent/50 bg-accent/15 text-accent'
                      : 'border-terminal-600 bg-terminal-850 text-slate-400 hover:text-slate-200',
                  )}
                >
                  <CalendarClock className="h-3 w-3" /> Custom
                </button>
              </div>
            </div>

            {preset === 'custom' ? (
              <div className="space-y-2 rounded border border-terminal-700 bg-terminal-850/40 p-2">
                <label className="block">
                  <span className="field-label">From</span>
                  <input
                    type="datetime-local"
                    value={customFrom}
                    onChange={(e) => setCustomRange(e.target.value, customTo)}
                    className="h-8 w-full rounded border border-terminal-600 bg-terminal-850 px-2 text-[11px] text-slate-200 focus:border-accent/60 focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="field-label">To</span>
                  <input
                    type="datetime-local"
                    value={customTo}
                    onChange={(e) => setCustomRange(customFrom, e.target.value)}
                    className="h-8 w-full rounded border border-terminal-600 bg-terminal-850 px-2 text-[11px] text-slate-200 focus:border-accent/60 focus:outline-none"
                  />
                </label>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-2">
              <NumberField
                label="Start balance"
                value={startingBalance}
                min={1}
                max={1_000_000}
                step={100}
                onChange={setStartingBalance}
                suffix={currency}
              />
              <NumberField
                label="Loss cap"
                value={maxDailyLoss}
                min={0}
                max={100_000}
                step={10}
                onChange={setMaxDailyLoss}
                hint="0 = off"
              />
              <NumberField label="Multiplier" value={multiplier} min={1} max={2000} step={10} onChange={setMultiplier} suffix="x" />
              <label className="block">
                <span className="field-label">Speed</span>
                <select
                  value={speed}
                  onChange={(e) => setSpeed(e.target.value as typeof speed)}
                  className="h-8 w-full rounded border border-terminal-600 bg-terminal-850 px-1.5 text-[11px] text-slate-200 focus:border-accent/60 focus:outline-none"
                >
                  <option value="instant">Instant</option>
                  <option value="fast">Fast</option>
                  <option value="realtime">Real-time</option>
                </select>
              </label>
            </div>

            {/* The exact config being tested — the same object the live strategy uses. */}
            <div className="rounded border border-terminal-700 bg-terminal-850/40 p-2">
              <div className="mb-1.5 flex items-center gap-1.5">
                <Target className="h-3 w-3 text-violet-400" />
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Strategy 1 config under test
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[10px]">
                <Row label="Stake" value={`${strategyConfig.stake.toFixed(2)} ${currency}`} />
                <Row label="Stop loss" value={`${strategyConfig.stopLossTicks} pts`} />
                <Row label="Spike" value={`${strategyConfig.spikeThresholdPips} pts`} />
                <Row label="Breakeven" value={`${strategyConfig.breakevenTicks} pts`} />
                <Row label="Direction" value={testedDirection + (testedDirection !== naturalDirection ? ' (fade)' : '')} />
                <Row label="Max concurrent" value={String(strategyConfig.maxConcurrentTrades)} />
                <Row label="Per signal" value={`${strategyConfig.contractsPerSignal} contract(s)`} />
                <Row label="Lookback" value={`${strategyConfig.zoneLookbackBars} bars`} />
                <Row label="Zone buffer" value={`${strategyConfig.zoneBufferPips} pts`} />
                <Row label="Cooldown" value={`${strategyConfig.cooldownSeconds}s`} />
                <Row label="Spike exit" value={strategyConfig.closeOnSpike ? 'Close' : `Trail ${strategyConfig.trailCandles}b`} />
                <Row label="TP cap" value={strategyConfig.takeProfitTicks ? `${strategyConfig.takeProfitTicks} pts` : 'Off'} />
              </dl>
              <p className="mt-1.5 text-[9px] leading-relaxed text-slate-600">
                Change these in the live strategy controller — the backtest always uses exactly what you trade.
              </p>
            </div>

            <Button variant="primary" size="sm" className="w-full" onClick={() => void run()} disabled={running}>
              {running ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              {running ? 'Running…' : 'Run backtest'}
            </Button>

            {/* Progress */}
            {running || error ? (
              <div className="rounded border border-terminal-700 bg-terminal-950/60 p-2">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="uppercase tracking-wider text-slate-500">{phase}</span>
                  <span className="numeric text-slate-400">{Math.round(progress * 100)}%</span>
                </div>
                <div className="mt-1 h-1 overflow-hidden rounded bg-terminal-800">
                  <div
                    className="h-full bg-accent transition-[width] duration-150"
                    style={{ width: `${Math.max(2, progress * 100)}%` }}
                  />
                </div>
                <p className={cn('mt-1 text-[10px] leading-snug', error ? 'text-bear' : 'text-slate-500')}>
                  {error ?? progressMessage}
                </p>
              </div>
            ) : null}

            {/* History */}
            {history.length ? (
              <div className="rounded border border-terminal-700 bg-terminal-850/40 p-2">
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Recent runs
                </div>
                <div className="space-y-1">
                  {history.slice(0, 5).map((h) => (
                    <button
                      key={h.id}
                      onClick={() => {
                        setActiveResult(h);
                        setSelected(null);
                      }}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[10px] hover:bg-terminal-800',
                        shown?.id === h.id && 'bg-terminal-800',
                      )}
                    >
                      <span className="truncate text-slate-400">
                        {h.options.range.preset} · {h.data.ticks.toLocaleString()}t
                      </span>
                      <span className={cn('numeric font-semibold', pnlClass(h.metrics.netPnl))}>
                        {signedMoney(h.metrics.netPnl, currency)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {!running && !result ? (
              <div className="flex items-start gap-1.5 rounded border border-amberish/25 bg-amberish/5 p-2 text-[10px] leading-relaxed text-amberish/80">
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                <span>
                  Deriv publishes roughly a day of tick history for these synthetics. Longer ranges will start where
                  the history does — the result says so explicitly rather than padding.
                </span>
              </div>
            ) : null}
          </div>
        </aside>

        {/* ── results ───────────────────────────────────────────────────── */}
        <section className="panel min-h-0 lg:h-full">
          {!shown || !metrics ? (
            <EmptyState running={running} progressMessage={progressMessage} />
          ) : (
            <>
              {/* headline metrics */}
              <div className="grid shrink-0 grid-cols-2 gap-1.5 border-b border-terminal-700/70 p-2 sm:grid-cols-3 lg:grid-cols-6">
                <StatCard
                  label="Net P/L"
                  value={signedMoney(metrics.netPnl, currency)}
                  sub={`${metrics.returnPct >= 0 ? '+' : ''}${metrics.returnPct.toFixed(2)}% on ${money(metrics.startingBalance, currency)}`}
                  tone={toneForNumber(metrics.netPnl)}
                />
                <StatCard
                  label="Win rate"
                  value={`${metrics.winRate.toFixed(1)}%`}
                  sub={`${metrics.wins}W / ${metrics.losses}L / ${metrics.breakeven}BE`}
                  tone={metrics.winRate >= 50 ? 'bull' : 'bear'}
                />
                <StatCard
                  label="Trades"
                  value={String(metrics.trades)}
                  sub={`${metrics.tradeFrequency.toFixed(2)}/hour`}
                  tone="accent"
                />
                <StatCard
                  label="Profit factor"
                  value={Number.isFinite(metrics.profitFactor) ? metrics.profitFactor.toFixed(2) : '∞'}
                  sub={`Expectancy ${signedMoney(metrics.expectancy, currency)}`}
                  tone={metrics.profitFactor >= 1 ? 'bull' : 'bear'}
                />
                <StatCard
                  label="Max drawdown"
                  value={money(metrics.maxDrawdown, currency)}
                  sub={`${metrics.maxDrawdownPct.toFixed(2)}% peak-to-trough`}
                  tone={metrics.maxDrawdown > 0 ? 'amber' : 'neutral'}
                />
                <StatCard
                  label="Closing equity"
                  value={money(metrics.endingBalance, currency)}
                  sub={`${metrics.totalCommission.toFixed(2)} commission paid`}
                  tone={toneForNumber(metrics.netPnl)}
                />
              </div>

              {/* window + tabs */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-terminal-700/70 px-2 py-1.5">
                <div className="flex items-center gap-1">
                  <TabButton active={tab === 'chart'} onClick={() => setTab('chart')} icon={<LineChart className="h-3 w-3" />}>
                    Chart
                  </TabButton>
                  <TabButton active={tab === 'trades'} onClick={() => setTab('trades')} icon={<Table2 className="h-3 w-3" />}>
                    Trades ({metrics.trades})
                  </TabButton>
                  <TabButton active={tab === 'analysis'} onClick={() => setTab('analysis')} icon={<BarChart3 className="h-3 w-3" />}>
                    Analysis
                  </TabButton>
                </div>
                <div className="flex items-center gap-2 text-[10px] text-slate-500">
                  <span className="numeric">
                    {new Date(shown.data.from * 1000).toLocaleString()} → {new Date(shown.data.to * 1000).toLocaleTimeString()}
                  </span>
                  {tab === 'chart' ? (
                    <>
                      <div className="flex overflow-hidden rounded border border-terminal-600">
                        <button
                          onClick={() => setView('equity')}
                          className={cn('h-6 px-2 text-[10px] font-semibold', view === 'equity' ? 'bg-accent/20 text-accent' : 'text-slate-500')}
                        >
                          Equity
                        </button>
                        <button
                          onClick={() => setView('price')}
                          className={cn('h-6 px-2 text-[10px] font-semibold', view === 'price' ? 'bg-accent/20 text-accent' : 'text-slate-500')}
                        >
                          Price
                        </button>
                      </div>
                      {view === 'price' ? (
                        <div className="flex overflow-hidden rounded border border-terminal-600">
                          {TIMEFRAMES.map((tf) => (
                            <button
                              key={tf.value}
                              onClick={() => setTimeframe(tf.value)}
                              className={cn(
                                'h-6 px-1.5 text-[10px] font-semibold',
                                timeframe === tf.value ? 'bg-accent/20 text-accent' : 'text-slate-500',
                              )}
                            >
                              {tf.label}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col">
                {tab === 'chart' ? (
                  <BacktestChart
                    result={shown}
                    candles={candles}
                    timeframe={timeframe}
                    view={view}
                    selectedTrade={selected}
                    onSelectTrade={setSelected}
                  />
                ) : null}
                {tab === 'trades' ? (
                  <BacktestTradesTable result={shown} selected={selected} onSelect={setSelected} />
                ) : null}
                {tab === 'analysis' ? <AnalysisPanel result={shown} currency={currency} /> : null}
              </div>

              {selected ? (
                <SelectedTradeBar trade={selected} result={shown} currency={currency} onClose={() => setSelected(null)} />
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-slate-600">{label}</dt>
      <dd className="numeric text-right text-slate-300">{value}</dd>
    </>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex h-6 items-center gap-1 rounded px-1.5 text-[10px] font-semibold transition-colors',
        active ? 'bg-accent/15 text-accent' : 'text-slate-500 hover:bg-terminal-800 hover:text-slate-300',
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function EmptyState({ running, progressMessage }: { running: boolean; progressMessage: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {running ? (
        <RefreshCw className="h-7 w-7 animate-spin text-accent" />
      ) : (
        <BarChart3 className="h-7 w-7 text-slate-700" />
      )}
      <p className="text-sm font-medium text-slate-300">{running ? 'Replaying history…' : 'No backtest yet'}</p>
      <p className="max-w-md text-[11px] leading-relaxed text-slate-500">
        {running
          ? progressMessage
          : 'Pick a range and run the strategy against real Deriv tick history. Every entry, stop and exit is priced at the tick that caused it, using the same multiplier maths the exchange applies.'}
      </p>
    </div>
  );
}

function SelectedTradeBar({
  trade,
  result,
  currency,
  onClose,
}: {
  trade: BacktestTrade;
  result: BacktestResult;
  currency: string;
  onClose: () => void;
}) {
  const points = trade.direction === 'BUY' ? (trade.exitSpot - trade.entrySpot) / 0.01 : (trade.entrySpot - trade.exitSpot) / 0.01;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-terminal-700/70 bg-terminal-950/60 px-2 py-1.5 text-[10px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="numeric font-semibold text-slate-200">#{trade.contractId}</span>
        <span className={trade.direction === 'BUY' ? 'text-bull' : 'text-bear'}>{trade.direction}</span>
        <span className="numeric text-slate-400">
          {trade.entrySpot.toFixed(2)} → {trade.exitSpot.toFixed(2)}
        </span>
        <span className={cn('numeric', pnlClass(points))}>{points.toFixed(1)} pts</span>
        <span className={cn('numeric font-semibold', pnlClass(trade.netPnl))}>{signedMoney(trade.netPnl, currency)}</span>
        <span className="text-slate-600">gross {signedMoney(trade.grossPnl, currency)} · comm −{trade.commission.toFixed(2)}</span>
        <span className="text-slate-600">
          opened {timeOnly(trade.openedAt)} · closed {timeOnly(trade.closedAt)}
        </span>
        <span className="text-slate-600">
          MAE {trade.maxAdversePoints.toFixed(0)} · MFE {trade.maxFavourablePoints.toFixed(0)}
        </span>
        <span className="text-slate-600">equity {money(trade.equityAfter, currency)}</span>
        <span className="text-slate-500">{trade.closeReason}</span>
      </div>
      <button onClick={onClose} className="rounded px-1.5 py-0.5 text-slate-500 hover:bg-terminal-800 hover:text-slate-200">
        close
      </button>
      <span className="sr-only">{result.data.symbol}</span>
    </div>
  );
}

function AnalysisPanel({ result, currency }: { result: BacktestResult; currency: string }) {
  const m = result.metrics;
  const exits = [
    { label: 'Spike captured', value: m.spikeExits, tone: 'bg-bull' },
    { label: 'Hard stop', value: m.hardStopExits, tone: 'bg-bear' },
    { label: 'Breakeven stop', value: m.breakevenExits, tone: 'bg-amberish' },
    { label: 'Take profit', value: m.takeProfitExits, tone: 'bg-bull/70' },
    { label: 'Trail complete', value: m.trailExits, tone: 'bg-accent' },
    { label: 'End of data', value: m.endOfDataExits, tone: 'bg-slate-600' },
  ].filter((e) => e.value > 0);
  const totalExits = exits.reduce((a, e) => a + e.value, 0) || 1;

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <div className="grid gap-3 lg:grid-cols-2">
        <section className="rounded-lg border border-terminal-700 bg-terminal-850/40 p-2.5">
          <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Exit breakdown</h3>
          <div className="space-y-1.5">
            {exits.map((e) => (
              <div key={e.label} className="flex items-center gap-2">
                <span className="w-28 shrink-0 text-[10px] text-slate-400">{e.label}</span>
                <div className="h-2 flex-1 overflow-hidden rounded bg-terminal-800">
                  <div className={cn('h-full', e.tone)} style={{ width: `${(e.value / totalExits) * 100}%` }} />
                </div>
                <span className="numeric w-10 text-right text-[10px] text-slate-300">{e.value}</span>
                <span className="numeric w-10 text-right text-[10px] text-slate-600">
                  {((e.value / totalExits) * 100).toFixed(0)}%
                </span>
              </div>
            ))}
            {!exits.length ? <p className="text-[10px] text-slate-600">No exits to break down.</p> : null}
          </div>
        </section>

        <section className="rounded-lg border border-terminal-700 bg-terminal-850/40 p-2.5">
          <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Trade statistics</h3>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px]">
            <Row label="Gross profit" value={signedMoney(m.grossProfit, currency)} />
            <Row label="Gross loss" value={signedMoney(-m.grossLoss, currency)} />
            <Row label="Average win" value={signedMoney(m.averageWin, currency)} />
            <Row label="Average loss" value={signedMoney(m.averageLoss, currency)} />
            <Row label="Largest win" value={signedMoney(m.largestWin, currency)} />
            <Row label="Largest loss" value={signedMoney(m.largestLoss, currency)} />
            <Row label="Net points" value={`${m.netPoints.toFixed(1)} pts`} />
            <Row label="Commission" value={`−${m.totalCommission.toFixed(2)}`} />
            <Row label="Avg hold" value={`${m.averageHoldSeconds.toFixed(0)}s`} />
            <Row label="Max concurrent" value={String(m.maxConcurrent)} />
            <Row label="Win streak" value={String(m.maxWinStreak)} />
            <Row label="Loss streak" value={String(m.maxLossStreak)} />
            <Row label="Sharpe (per trade)" value={m.sharpe.toFixed(2)} />
            <Row label="Armed time" value={`${m.armedPct.toFixed(1)}%`} />
          </dl>
        </section>
      </div>

      <section className="rounded-lg border border-terminal-700 bg-terminal-850/40 p-2.5">
        <h3 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Why these numbers are trustworthy
        </h3>
        <ul className="space-y-1 text-[10px] leading-relaxed text-slate-500">
          <li>
            • The real <code className="text-slate-400">SpikeHunterStrategy</code> was driven tick by tick — not a
            reimplementation. Its state machine, cooldowns and trailing rule all ran for real.
          </li>
          <li>
            • Each entry filled at the quote of the tick that armed the setup; each exit at the quote that tripped the
            rule. No bar-close approximations, no mid-price fills.
          </li>
          <li>
            • P/L is <code className="text-slate-400">stake × multiplier × %move − commission</code>, floored at
            −stake — the same function the simulator and live terminal use.
          </li>
          <li>
            • The strategy only ever saw candles built from ticks up to and including the current one, so there is no
            look-ahead. A test pins this by appending future ticks and asserting the result is unchanged.
          </li>
          {result.data.truncated ? (
            <li className="text-amberish/80">
              • Note: Deriv had less history than the window you asked for, so this covers{' '}
              {result.data.ticks.toLocaleString()} ticks from {new Date(result.data.from * 1000).toLocaleString()}.
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}
