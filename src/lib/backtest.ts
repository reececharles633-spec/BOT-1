/**
 * backtest.ts — replay the real strategy over real historical ticks.
 * ---------------------------------------------------------------------------
 * Fidelity is the whole point, so this engine makes no shortcuts:
 *
 *  **It runs the real strategy.** `SpikeHunterStrategy` is constructed with the
 *  exact config the operator uses live and driven tick by tick through its
 *  public `onTick` / `onCandle` / `onHeartbeat` interface. If the strategy
 *  changes, backtests change with it.
 *
 *  **It sees only the past.** The `MarketState` handed to the strategy on tick
 *  *i* is built from ticks 0..i only. The extra history fetched for warm-up
 *  sits strictly *before* the replay window, so structure is available on the
 *  first tick without leaking a single future price.
 *
 *  **Every callback is awaited.** `onTick` is async, and a strategy that fires
 *  an entry mid-await must not race the next tick. The replay advances only
 *  once the strategy has settled, so decision order matches live exactly.
 *
 *  **Fills happen at the tick that caused them.** Entries fill at the quote of
 *  the tick that armed the setup; exits fill at the quote of the tick that
 *  tripped the rule. `expectedPrice` is compared to the fill so slippage is
 *  reported the same way the live ledger reports it.
 *
 *  **P/L uses the exchange formula** (`lib/multiplier.ts`): stake × multiplier ×
 *  %move − round-trip commission, floored at −stake. The simulator uses the same
 *  function, so a replay predicts what the demo account would have booked.
 *
 *  **Simulated clock.** The strategy reads `Date.now()` for cooldowns. The
 *  process clock is pinned to the replayed tick while its callbacks run, so a
 *  45-second cooldown elapses in market time rather than in the microseconds it
 *  takes to crunch the next tick.
 */
import { SpikeHunterStrategy, buildStructureZones, resolveDirection } from '@/strategies/Strategy1_SpikeHunter';
import type { SpikeHunterConfig } from '@/strategies/Strategy1_SpikeHunter';
import type { MarketState, StrategyContext } from '@/types/strategy';
import type { ClosedTrade, OpenPosition, RiskLimits, TradeDirection } from '@/types/trading';
import type { Candle, SymbolCode, Tick, Timeframe, Zone } from '@/types/market';
import { INSTRUMENTS, TIMEFRAMES } from '@/types/market';
import type {
  BacktestData,
  ReplayTick,
  BacktestMetrics,
  BacktestOptions,
  BacktestProgress,
  BacktestResult,
  BacktestTrade,
  BacktestZoneMarker,
  EquityPoint,
} from '@/types/backtest';
import { multiplierPnl, roundTripCommission } from '@/lib/multiplier';
import { findSwings, pointsToPrice, priceDeltaToPoints, roundTo } from '@/lib/indicators';

/** Candles retained per timeframe (matches the live store). */
const CANDLE_LIMIT = 500;
/** Ticks between strategy heartbeats (~= 1s of market time at 24 ticks). */
const HEARTBEAT_TICKS = 24;
/** Ticks between derived-market-state refreshes. */
const STATE_REFRESH_TICKS = 12;

type LogSink = (level: string, message: string) => void;

/**
 * Pacing for the replay loop.
 *
 *  instant  — no yielding at all. Fastest, used for tests and batch research.
 *  fast     — yields to the event loop every 500 ticks so the UI can paint.
 *  realtime — additionally waits until the replayed clock has "caught up" with
 *             the original tick spacing, so the run takes roughly as long as
 *             the market did. Useful for watching a strategy behave.
 */
const PACE_FAST_CHUNK = 500;
const PACE_REALTIME_CHUNK = 50;

const nextFrame = () =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });

interface ReplayPosition extends OpenPosition {
  entryIndex: number;
  maxAdverse: number;
  maxFavourable: number;
}

interface Book {
  positions: ReplayPosition[];
  closed: ClosedTrade[];
}

export interface RunBacktestHooks {
  onProgress?: (progress: BacktestProgress) => void;
  log?: LogSink;
}

/**
 * Replay `data` under `options`.
 *
 * Ticks strictly before `options.range.from` are treated as warm-up: the
 * strategy is fed candles and market state but is not enabled, so it cannot
 * trade them. Stats, trades and the equity curve only cover the requested
 * window.
 */
export async function runBacktest(
  data: BacktestData,
  options: BacktestOptions,
  hooks: RunBacktestHooks = {},
): Promise<BacktestResult> {
  const started = performance.now();
  const { onProgress, log = () => {} } = hooks;
  const symbol = options.symbol;
  const multiplier = options.multiplier || 100;
  const config: SpikeHunterConfig = { ...options.config, symbol };
  const notes: string[] = [];

  if (!data.ticks.length) {
    onProgress?.({ phase: 'done', progress: 1, message: 'No ticks in the requested window.' });
    return emptyResult(options, data, started, [
      'No historical ticks were returned for this window. Deriv publishes roughly a day of tick history for these synthetics — try a shorter range.',
    ]);
  }

  const windowTicks = data.ticks.filter((t) => t.epoch >= options.range.from);
  if (!windowTicks.length) {
    onProgress?.({ phase: 'done', progress: 1, message: 'No ticks inside the window.' });
    return emptyResult(options, data, started, ['The requested window contained no tradable ticks.']);
  }

  if (data.truncated) {
    notes.push(
      'Deriv does not publish that much tick history, so the replay starts at the oldest tick it does have.',
    );
  }
  const firstWindowIndex = data.ticks.findIndex((t) => t.epoch >= options.range.from);
  const firstWindowEpoch = windowTicks[0].epoch;
  if (firstWindowEpoch > options.range.from + 120) {
    notes.push(
      `Replay begins ${Math.round((firstWindowEpoch - options.range.from) / 60)}m after the requested start — that is where the available tick history begins.`,
    );
  }

  // ── state ────────────────────────────────────────────────────────────────
  const book: Book = { positions: [], closed: [] };
  const trades: BacktestTrade[] = [];
  const zones: BacktestZoneMarker[] = [];
  const candleSets: Record<Timeframe, Candle[]> = { 60: [], 300: [], 900: [] };
  const recentDeltas: number[] = [];
  let zoneSnapshot: Zone[] = [];
  let lastZoneEpoch = 0;
  let contractSeq = 9_000_000;
  let currentTick: ReplayTick | null = null;
  let currentEpoch = data.ticks[0].epoch;
  let armedTicks = 0;
  let maxConcurrent = 0;
  let blockedReasons = new Set<string>();

  const risk: RiskLimits = {
    maxStakePerTrade: Math.max(config.stake * 20, 1000),
    // Headroom for the full batch: one signal can open `contractsPerSignal`
    // contracts, and the strategy's own `maxConcurrentTrades` is the real cap.
    maxOpenPositions: Math.max(config.maxConcurrentTrades, 1) + Math.max(config.contractsPerSignal ?? 1, 1),
    maxDailyLoss: options.maxDailyLoss,
    tradingHalted: false,
    allowRealTrading: true, // a replay never touches real money
  };

  // ── simulated clock ──────────────────────────────────────────────────────
  const realNow = Date.now.bind(Date);
  let clockPinned = false;
  const pinClock = (epoch: number) => {
    currentEpoch = epoch;
    if (!clockPinned) {
      clockPinned = true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Date as any).now = () => currentEpoch * 1000;
    }
  };
  const unpinClock = () => {
    if (!clockPinned) return;
    clockPinned = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Date as any).now = realNow;
  };

  // ── fills ────────────────────────────────────────────────────────────────
  const fillEntry = (params: {
    symbol: SymbolCode;
    direction: TradeDirection;
    stake: number;
    stopLossTicks: number;
    strategyId: string;
    reason: string;
    manualDirection?: boolean;
  }): OpenPosition | null => {
    const tick = currentTick;
    if (!tick) return null;
    const stake = roundTo(params.stake, 2);
    if (stake <= 0) {
      blockedReasons.add('Stake was zero or negative.');
      return null;
    }
    if (stake > risk.maxStakePerTrade) {
      blockedReasons.add(`Stake ${stake} exceeded the per-trade cap.`);
      return null;
    }
    // Slot accounting is per strategy, exactly like live. A batch of contracts
    // fills one after another and each one consumes a slot, so a 3-contract
    // signal needs 3 free slots (or fills as many as are left).
    const owned = book.positions.filter((p) => p.strategyId === params.strategyId);
    if (owned.length >= Math.max(1, config.maxConcurrentTrades)) return null;

    contractSeq += 1;
    const contractId = String(contractSeq);
    const stop = stopPrice(tick.quote, params.direction, params.stopLossTicks);
    const position: ReplayPosition = {
      contractId,
      longcode: `Replay ${params.direction} ${symbol}`,
      symbol,
      direction: params.direction,
      contractType: params.direction === 'BUY' ? 'MULTUP' : 'MULTDOWN',
      stake,
      entrySpot: tick.quote,
      currentSpot: tick.quote,
      profit: 0,
      priceDelta: 0,
      multiplier,
      boughtAt: tick.epoch * 1000,
      updatedAt: tick.epoch * 1000,
      stopLoss: stop,
      takeProfit: null,
      hardStopPrice: stop,
      breakevenArmed: false,
      spikeCaptured: false,
      strategyId: params.strategyId,
      peakFavourable: 0,
      closing: false,
      simulated: true,
      manualDirection: params.manualDirection ?? false,
      entryIndex: tick.index,
      maxAdverse: 0,
      maxFavourable: 0,
    };
    book.positions.push(position);
    maxConcurrent = Math.max(maxConcurrent, book.positions.length);
    return position;
  };

  const fillExit = (contractId: string, reason: string, expectedPrice?: number): void => {
    const index = book.positions.findIndex((p) => p.contractId === contractId);
    if (index < 0) return;
    const position = book.positions[index];
    const tick = currentTick;
    const exitSpot = tick ? tick.quote : expectedPrice ?? position.currentSpot;

    const pnl = multiplierPnl({
      direction: position.direction,
      stake: position.stake,
      entrySpot: position.entrySpot,
      exitSpot,
      multiplier,
    });

    const trade: BacktestTrade = {
      contractId,
      symbol: position.symbol,
      direction: position.direction,
      contractType: position.contractType,
      stake: position.stake,
      payout: roundTo(position.stake + pnl.net, 2),
      netPnl: pnl.net,
      entrySpot: position.entrySpot,
      exitSpot,
      openedAt: position.boughtAt,
      closedAt: (tick?.epoch ?? currentEpoch) * 1000,
      outcome: pnl.net > 0.005 ? 'WIN' : pnl.net < -0.005 ? 'LOSS' : 'BREAKEVEN',
      slippagePoints: expectedPrice ? roundTo((exitSpot - expectedPrice) / 0.01, 2) : 0,
      closeReason: reason,
      strategyId: position.strategyId,
      simulated: true,
      entryIndex: position.entryIndex,
      exitIndex: tick?.index ?? position.entryIndex,
      commission: pnl.commission,
      grossPnl: pnl.gross,
      equityAfter: 0, // assigned in the post-pass
      exitReason: classifyExit(reason),
      maxAdversePoints: position.maxAdverse,
      maxFavourablePoints: position.maxFavourable,
    };

    book.positions.splice(index, 1);
    book.closed.push(trade);
    trades.push(trade);
  };

  // ── strategy context ─────────────────────────────────────────────────────
  const context: StrategyContext = {
    log: (level, message) => log(level, message),
    executeEntry: async (params) => fillEntry(params),
    closePosition: async (contractId, reason, expectedPrice) => fillExit(contractId, reason, expectedPrice),
    updatePosition: (contractId, patch) => {
      const position = book.positions.find((p) => p.contractId === contractId);
      if (position) Object.assign(position, patch, { updatedAt: currentEpoch * 1000 });
    },
    getOpenPositions: () => book.positions,
    getClosedTrades: () => book.closed,
    isTradingAllowed: () => {
      if (options.maxDailyLoss > 0) {
        const realised = book.closed.reduce((acc, t) => acc + t.netPnl, 0);
        if (realised <= -options.maxDailyLoss) return { allowed: false, reason: 'daily loss cap reached' };
      }
      return { allowed: true };
    },
    now: () => currentEpoch * 1000,
  };

  const strategy = new SpikeHunterStrategy(config, context);

  // ── replay ───────────────────────────────────────────────────────────────
  const total = data.ticks.length;
  const wallClockStart = Date.now();
  const marketClockStart = data.ticks[0].epoch;
  const speed = options.speed ?? 'instant';

  for (let i = 0; i < total; i += 1) {
    // Yield to the host so progress actually paints during longer replays.
    if (speed === 'fast' && i > 0 && i % PACE_FAST_CHUNK === 0) {
      await nextFrame();
    } else if (speed === 'realtime' && i > 0 && i % PACE_REALTIME_CHUNK === 0) {
      const marketElapsed = data.ticks[i].epoch - marketClockStart;
      const wallElapsed = (Date.now() - wallClockStart) / 1000;
      const ahead = marketElapsed - wallElapsed;
      if (ahead > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(ahead, 0.25) * 1000));
      }
      await nextFrame();
    }

    const tick = data.ticks[i];
    // Hard stop at the end of the requested window. Without this, history
    // fetched beyond `to` would be replayed and the run would silently cover
    // more time than the operator asked for.
    if (tick.epoch > options.range.to) break;
    currentTick = tick;
    currentEpoch = tick.epoch;
    const inWindow = tick.epoch >= options.range.from;

    updateCandles(candleSets, tick);
    if (tick.change !== 0) {
      recentDeltas.push(tick.change);
      if (recentDeltas.length > 500) recentDeltas.shift();
    }

    // Refresh derived state on a cadence, and structure at most once a minute
    // of market time — the same throttle the live strategy applies.
    if (i % STATE_REFRESH_TICKS === 0 && tick.epoch - lastZoneEpoch >= 60) {
      lastZoneEpoch = tick.epoch;
      zoneSnapshot = deriveZones(candleSets, config, symbol);
      if (inWindow && zoneSnapshot.length) {
        const top = zoneSnapshot[0];
        zones.push({ time: tick.epoch, price: top.price, kind: top.kind, touches: top.touches });
      }
    }

    // Mark open positions at this tick before the strategy evaluates it, so
    // risk decisions see the same P/L a live account would have seen.
    markToMarket(book.positions, tick, multiplier);

    const market: MarketState = {
      symbol,
      lastTick: tick,
      candles: candleSets,
      zones: zoneSnapshot,
      recentDeltas,
      volatility: volatilityOf(recentDeltas),
      serverTime: tick.epoch * 1000,
    };

    // Warm-up ticks build structure but are not tradable.
    if (inWindow) strategy.enabled = true;

    pinClock(tick.epoch);
    try {
      await strategy.onTick(tick, market);
      if (inWindow && i % HEARTBEAT_TICKS === 0) {
        await strategy.onHeartbeat();
        const m1 = candleSets[60];
        const lastBar = m1[m1.length - 1];
        if (lastBar) await strategy.onCandle(lastBar, 60);
      }
    } finally {
      unpinClock();
    }

    if (inWindow) {
      if (strategy.getStatus().state === 'ARMED') armedTicks += 1;
    }

    if (onProgress && (i % 2000 === 0 || i === total - 1)) {
      onProgress({
        phase: 'replaying',
        progress: (i + 1) / total,
        message: `${(i + 1).toLocaleString()} / ${total.toLocaleString()} ticks · ${trades.length} trades`,
        ticksSoFar: i + 1,
      });
    }
  }

  // Anything still open at the end of the window is closed at the last quote.
  const lastTick: ReplayTick = currentTick ?? data.ticks[data.ticks.length - 1];
  currentTick = lastTick;
  currentEpoch = lastTick.epoch;
  for (const position of [...book.positions]) {
    fillExit(position.contractId, 'End of data', lastTick.quote);
  }

  if (!trades.length) {
    const status = strategy.getStatus();
    notes.push(
      `The strategy never took a trade in this window. Final state: ${status.state} — ${status.message}`,
    );
    if (blockedReasons.size) notes.push(...[...blockedReasons].slice(0, 4));
  }

  // ── post-pass ────────────────────────────────────────────────────────────
  const curve = buildEquityCurve(trades, options.startingBalance, firstWindowEpoch, lastTick.epoch);
  const equityAt = new Map<number, number>();
  for (const point of curve.points) equityAt.set(point.time, point.equity);
  let runningEquity = options.startingBalance;
  for (const trade of trades) {
    runningEquity = roundTo(runningEquity + trade.netPnl, 2);
    trade.equityAfter = roundTo(equityAt.get(Math.floor(trade.closedAt / 1000)) ?? runningEquity, 2);
  }

  const marketSeconds = Math.max(lastTick.epoch - firstWindowEpoch, 1);
  const windowTickCount = windowTicks.length;
  const metrics = computeMetrics(trades, {
    startingBalance: options.startingBalance,
    marketSeconds,
    armedPct: windowTickCount ? (armedTicks / windowTickCount) * 100 : 0,
    maxConcurrent,
    equityCurve: curve.points,
  });

  onProgress?.({ phase: 'done', progress: 1, message: `${trades.length} trades replayed.` });

  return {
    id: `bt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ranAt: Date.now(),
    options: { ...options, config },
    data: {
      source: data.source,
      ticks: windowTickCount,
      from: firstWindowEpoch,
      to: lastTick.epoch,
      truncated: data.truncated,
      symbol,
      batches: data.batches,
    },
    trades,
    metrics,
    equityCurve: curve.points,
    zones: dedupeZones(zones),
    elapsedMs: Math.round(performance.now() - started),
    notes,
    // Only the requested window — the warm-up prefix stays internal, so the
    // price chart shows exactly the period that was tested.
    ticks: data.ticks.slice(firstWindowIndex),
  };
}

// ──────────────────────────────────────────────────────────────── helpers ──

function stopPrice(entry: number, direction: TradeDirection, ticks: number): number {
  const offset = pointsToPrice(ticks);
  return roundTo(direction === 'BUY' ? entry - offset : entry + offset, 4);
}

function updateCandles(sets: Record<Timeframe, Candle[]>, tick: Tick): void {
  for (const { value } of TIMEFRAMES) {
    const series = sets[value];
    const bucket = Math.floor(tick.epoch / value) * value;
    const last = series[series.length - 1];
    if (last && bucket === last.time) {
      if (tick.quote > last.high) last.high = tick.quote;
      if (tick.quote < last.low) last.low = tick.quote;
      last.close = tick.quote;
    } else if (!last || bucket > last.time) {
      series.push({ time: bucket, open: tick.quote, high: tick.quote, low: tick.quote, close: tick.quote });
      if (series.length > CANDLE_LIMIT) series.splice(0, series.length - CANDLE_LIMIT);
    }
  }
}

/**
 * Mirror of `SpikeHunterStrategy.refreshZones`, using the same helpers and the
 * same configuration. The strategy keeps its zones private, so the engine
 * recomputes them for display — with identical inputs it produces identical
 * output, which the test suite pins.
 */
export function deriveZones(
  sets: Record<Timeframe, Candle[]>,
  config: SpikeHunterConfig,
  symbol: SymbolCode,
): Zone[] {
  const m15 = sets[900] ?? [];
  const m5 = sets[300] ?? [];
  const source = m15.length >= 20 ? m15 : m5;
  const timeframe: Timeframe = m15.length >= 20 ? 900 : 300;
  if (source.length < 12) return [];

  const window = source.slice(-config.zoneLookbackBars);
  const swings = findSwings(window, 2);
  const buffer = pointsToPrice(config.zoneBufferPips, INSTRUMENTS[symbol].pipSize);
  // One implementation shared with the live strategy, so the replay cannot
  // disagree with it about which levels exist.
  const zones = buildStructureZones(swings, window, {
    buffer,
    pipSize: INSTRUMENTS[symbol].pipSize,
    timeframe,
    minZoneTouches: config.minZoneTouches,
  });
  // Same rule as the live strategy: the zone side follows the traded direction,
  // so a fade (selling Boom) hunts resistance rather than support.
  const wanted: Zone['kind'] = resolveDirection(symbol, config.direction ?? 'auto') === 'BUY' ? 'support' : 'resistance';
  return zones.filter((z) => z.kind === wanted);
}

function volatilityOf(deltas: number[]): number {
  if (!deltas.length) return 0;
  const recent = deltas.slice(-40);
  return Math.sqrt(recent.reduce((a, b) => a + b * b, 0) / recent.length);
}

function classifyExit(reason: string): BacktestTrade['exitReason'] {
  const r = reason.toLowerCase();
  if (r.includes('hard stop')) return 'hard-stop';
  if (r.includes('breakeven')) return 'breakeven';
  if (r.includes('spike')) return 'spike';
  if (r.includes('take profit')) return 'take-profit';
  if (r.includes('trail')) return 'trail';
  if (r.includes('end of data')) return 'end-of-data';
  return 'manual';
}

function markToMarket(positions: ReplayPosition[], tick: Tick, multiplier: number): void {
  for (const position of positions) {
    const pnl = multiplierPnl({
      direction: position.direction,
      stake: position.stake,
      entrySpot: position.entrySpot,
      exitSpot: tick.quote,
      multiplier,
    });
    position.currentSpot = tick.quote;
    position.profit = pnl.net;
    const signed = priceDeltaToPoints(tick.quote - position.entrySpot);
    position.priceDelta = signed;
    const favourable = position.direction === 'BUY' ? signed : -signed;
    if (favourable > position.maxFavourable) position.maxFavourable = favourable;
    if (-favourable > position.maxAdverse) position.maxAdverse = -favourable;
    if (favourable > position.peakFavourable) position.peakFavourable = favourable;
  }
}

function dedupeZones(markers: BacktestZoneMarker[]): BacktestZoneMarker[] {
  const out: BacktestZoneMarker[] = [];
  for (const marker of markers) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.price - marker.price) < 0.01 && prev.kind === marker.kind) continue;
    out.push(marker);
  }
  // Keep the payload small enough to hold in memory for long ranges.
  if (out.length <= 600) return out;
  const step = Math.ceil(out.length / 600);
  return out.filter((_, i) => i % step === 0);
}

function buildEquityCurve(
  trades: BacktestTrade[],
  startingBalance: number,
  startEpoch: number,
  endEpoch: number,
): { points: EquityPoint[] } {
  const points: EquityPoint[] = [{ time: startEpoch, equity: startingBalance, drawdown: 0 }];
  let equity = startingBalance;
  let peak = startingBalance;
  for (const trade of trades) {
    equity = roundTo(equity + trade.netPnl, 2);
    peak = Math.max(peak, equity);
    points.push({ time: Math.floor(trade.closedAt / 1000), equity, drawdown: roundTo(-(peak - equity), 2) });
  }
  points.push({ time: endEpoch, equity, drawdown: points[points.length - 1].drawdown });
  return { points };
}

export interface MetricInputs {
  startingBalance: number;
  marketSeconds: number;
  armedPct: number;
  maxConcurrent: number;
  equityCurve: EquityPoint[];
}

export function computeMetrics(trades: BacktestTrade[], input: MetricInputs): BacktestMetrics {
  const wins = trades.filter((t) => t.outcome === 'WIN');
  const losses = trades.filter((t) => t.outcome === 'LOSS');
  const breakeven = trades.filter((t) => t.outcome === 'BREAKEVEN');
  const grossProfit = roundTo(wins.reduce((a, t) => a + t.netPnl, 0), 2);
  const grossLoss = roundTo(Math.abs(losses.reduce((a, t) => a + t.netPnl, 0)), 2);
  const netPnl = roundTo(trades.reduce((a, t) => a + t.netPnl, 0), 2);
  const endingBalance = roundTo(input.startingBalance + netPnl, 2);

  let streak = 0;
  let maxLossStreak = 0;
  let maxWinStreak = 0;
  for (const trade of trades) {
    if (trade.outcome === 'LOSS') {
      streak = Math.min(streak, 0) - 1;
      maxLossStreak = Math.max(maxLossStreak, Math.abs(streak));
    } else if (trade.outcome === 'WIN') {
      streak = Math.max(streak, 0) + 1;
      maxWinStreak = Math.max(maxWinStreak, streak);
    } else {
      streak = 0;
    }
  }

  const returns = trades.map((t) => t.netPnl / (t.stake || 1));
  const mean = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance = returns.length ? returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length : 0;
  const std = Math.sqrt(variance);

  let peak = input.equityCurve.length ? input.equityCurve[0].equity : input.startingBalance;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  for (const point of input.equityCurve) {
    peak = Math.max(peak, point.equity);
    const drawdown = peak - point.equity;
    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown;
      maxDrawdownPct = peak > 0 ? (drawdown / peak) * 100 : 0;
    }
  }

  const holdSeconds = trades.map((t) => (t.closedAt - t.openedAt) / 1000);
  const netPoints = trades.reduce(
    (acc, t) =>
      acc + priceDeltaToPoints(t.direction === 'BUY' ? t.exitSpot - t.entrySpot : t.entrySpot - t.exitSpot),
    0,
  );

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: breakeven.length,
    winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
    netPnl,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? roundTo(grossProfit / grossLoss, 2) : grossProfit > 0 ? Infinity : 0,
    expectancy: trades.length ? roundTo(netPnl / trades.length, 2) : 0,
    averageWin: wins.length ? roundTo(grossProfit / wins.length, 2) : 0,
    averageLoss: losses.length ? roundTo(-grossLoss / losses.length, 2) : 0,
    largestWin: trades.length ? Math.max(...trades.map((t) => t.netPnl)) : 0,
    largestLoss: trades.length ? Math.min(...trades.map((t) => t.netPnl)) : 0,
    totalCommission: roundTo(trades.reduce((a, t) => a + t.commission, 0), 2),
    maxDrawdown: roundTo(maxDrawdown, 2),
    maxDrawdownPct: roundTo(maxDrawdownPct, 2),
    maxLossStreak,
    maxWinStreak,
    netPoints: roundTo(netPoints, 2),
    averageHoldSeconds: holdSeconds.length
      ? roundTo(holdSeconds.reduce((a, b) => a + b, 0) / holdSeconds.length, 1)
      : 0,
    tradeFrequency: roundTo(trades.length / Math.max(input.marketSeconds / 3600, 1 / 60), 2),
    startingBalance: input.startingBalance,
    endingBalance,
    returnPct: input.startingBalance ? roundTo((netPnl / input.startingBalance) * 100, 3) : 0,
    sharpe: std > 0 ? roundTo(mean / std, 3) : 0,
    spikeExits: trades.filter((t) => t.exitReason === 'spike').length,
    hardStopExits: trades.filter((t) => t.exitReason === 'hard-stop').length,
    breakevenExits: trades.filter((t) => t.exitReason === 'breakeven').length,
    takeProfitExits: trades.filter((t) => t.exitReason === 'take-profit').length,
    trailExits: trades.filter((t) => t.exitReason === 'trail').length,
    endOfDataExits: trades.filter((t) => t.exitReason === 'end-of-data').length,
    armedPct: roundTo(input.armedPct, 1),
    maxConcurrent: input.maxConcurrent,
  };
}

function emptyResult(
  options: BacktestOptions,
  data: BacktestData,
  started: number,
  notes: string[],
): BacktestResult {
  return {
    id: `bt-${Date.now()}`,
    ranAt: Date.now(),
    options,
    data: {
      source: data.source,
      ticks: data.ticks.length,
      from: options.range.from,
      to: options.range.to,
      truncated: data.truncated,
      symbol: options.symbol,
      batches: data.batches,
    },
    trades: [],
    metrics: computeMetrics([], {
      startingBalance: options.startingBalance,
      marketSeconds: 1,
      armedPct: 0,
      maxConcurrent: 0,
      equityCurve: [],
    }),
    equityCurve: [],
    zones: [],
    elapsedMs: Math.round(performance.now() - started),
    notes,
  };
}

/** Surfaced so the UI can explain the commission line it shows. */
export { roundTripCommission };
