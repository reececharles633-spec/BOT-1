/**
 * Strategy 1 — Asymmetric Spike Hunter
 * ---------------------------------------------------------------------------
 * Thesis: Boom 1000/500 drift *down* with a slow bleed and then spike *up*
 * violently; Crash 1000/500 do the mirror image. The asymmetry means you can
 * only ever trade the spike direction, must survive the bleed, and must exit
 * the moment the spike lands (or bail if the bleed exceeds your tolerance).
 *
 * Entry: price pulls back into a validated higher-timeframe support zone (Boom)
 *        or rallies into resistance (Crash) → setup ARMS.
 * Risk:  a hard stop at `stopLossTicks` points against entry.
 * Exit:  on a single-tick spike above `spikeThresholdPips` → capture, move to
 *        breakeven+1, then optionally trail over `trailCandles` bars.
 *
 * All numeric inputs are in **points** (Deriv quote units, 0.01 for these
 * synthetics) unless the label says otherwise. The UI converts.
 */
import type { Candle, Swing, SymbolCode, Tick, Timeframe, Zone } from '@/types/market';
import { INSTRUMENTS } from '@/types/market';
import type { EntryParams, OpenPosition, TradeDirection } from '@/types/trading';
import type {
  ITradingStrategy,
  MarketState,
  SetupState,
  StrategyContext,
  StrategyStatus,
} from '@/types/strategy';
import {
  atr,
  pointsToPrice,
  priceDeltaToPoints,
  roundTo,
  buildZones,
  findSwings,
} from '@/lib/indicators';

export interface SpikeHunterConfig {
  symbol: SymbolCode;
  /**
   * Which side to trade.
   *
   * `auto` keeps the instrument's natural bias (Boom → BUY the spike, Crash →
   * SELL it), which is the only side that has the asymmetric edge. `buy`/`sell`
   * let the operator fade the instrument instead: on Boom that means selling
   * the bleed, on Crash buying it. Both are routed through the same multiplier
   * maths and the same risk gates — nothing is blocked.
   */
  direction: TradingSide;
  stake: number;
  /** Points against entry before the hard exit fires. */
  stopLossTicks: number;
  /** Single-tick move (points) that counts as a spike. */
  spikeThresholdPips: number;
  /** Points of profit that trigger the breakeven shift. */
  breakevenTicks: number;
  /** Maximum simultaneous positions for this strategy. */
  maxConcurrentTrades: number;
  /**
   * How many contracts to open per signal.
   *
   * A confirmed setup fires this many entries back to back. They are separate
   * contracts with their own stops, so they scale the position exactly like a
   * bigger stake would, but each one can be closed independently.
   */
  contractsPerSignal: number;
  /** Bars of M15 history scanned for structure. */
  zoneLookbackBars: number;
  /** Points of proximity to a zone that arms the setup. */
  zoneBufferPips: number;
  /** Auto-close on spike (true) or hold with a trailing stop (false). */
  closeOnSpike: boolean;
  /** Bars to trail after a captured spike when closeOnSpike is false. */
  trailCandles: number;
  /** Minimum structural touches before a zone is tradeable. */
  minZoneTouches: number;
  /** Seconds to wait after an exit before re-arming. */
  cooldownSeconds: number;
  /** Hard take-profit cap in points (0 = rely on the spike exit only). */
  takeProfitTicks: number;
}

/** Operator-selectable side. `auto` = the instrument's spike direction. */
export type TradingSide = 'auto' | 'buy' | 'sell';

/**
 * The direction the spike (and therefore Strategy 1's edge) occurs in:
 * Boom spikes up, Crash spikes down.
 */
export function naturalDirection(symbol: SymbolCode): TradeDirection {
  return INSTRUMENTS[symbol].kind === 'boom' ? 'BUY' : 'SELL';
}

/** Resolve `auto | buy | sell` into a concrete order direction. */
export function resolveDirection(symbol: SymbolCode, side: TradingSide): TradeDirection {
  if (side === 'buy') return 'BUY';
  if (side === 'sell') return 'SELL';
  return naturalDirection(symbol);
}

export const DEFAULT_SPIKE_CONFIG: SpikeHunterConfig = {
  symbol: 'BOOM1000',
  direction: 'auto',
  stake: 0.5,
  stopLossTicks: 15,
  // A Boom 1000 spike is typically 40-80 points; 15 is a sane alert floor.
  spikeThresholdPips: 15,
  breakevenTicks: 10,
  maxConcurrentTrades: 1,
  contractsPerSignal: 1,
  zoneLookbackBars: 60,
  zoneBufferPips: 8,
  closeOnSpike: true,
  trailCandles: 3,
  minZoneTouches: 2,
  cooldownSeconds: 45,
  takeProfitTicks: 0,
};

/**
 * Build the support/resistance zones a spike setup can arm on.
 *
 * The clustering tolerance is the part that matters, and it is easy to get
 * wrong: it used to be derived from `zoneBufferPips` (the *arming* distance, 8
 * points by default). On an M15 chart a Boom index ranges over ~250 points and
 * the noise between ticks is a couple of points, so two swings essentially never
 * land within 12 points of each other — no zones, no arming, no trades. The
 * strategy looked broken when it was only mis-tuned.
 *
 * Tolerance is now a fraction of the chart's own volatility (ATR), which is what
 * "these two touches are the same level" actually means. `zoneBufferPips` keeps
 * its real job: how close price must come to a level before we act on it.
 */
export function buildStructureZones(
  swings: Swing[],
  candles: Candle[],
  opts: { buffer: number; pipSize: number; timeframe: Timeframe; minZoneTouches: number },
): Zone[] {
  const { buffer, pipSize, timeframe, minZoneTouches } = opts;
  const range = atr(candles, 14) ?? pointsToPrice(40, pipSize);
  // Half an average bar range groups neighbouring touches without merging
  // genuinely distinct levels. Never collapse below ~1.5x the arming buffer.
  const tolerance = Math.max(range * 0.5, buffer * 1.5, pointsToPrice(3, pipSize));

  const clustered = buildZones(swings, { tolerance, buffer, timeframe, limit: 8 });
  const strong = clustered.filter((z) => z.touches >= Math.max(1, minZoneTouches));
  if (strong.length) return strong;

  // Nothing repeated yet. Rather than sit idle waiting for a level to be hit
  // twice, fall back to the single-touch levels — a swing high/low *is* a
  // structural level, it has simply not been revisited in this window. The
  // strategy still requires price to reach it before trading, so this widens
  // opportunity without inventing entries.
  return [...clustered].sort((a, b) => b.touches - a.touches).slice(0, 4);
}

const MAX_RECENT_DELTAS = 500;

export class SpikeHunterStrategy implements ITradingStrategy {
  readonly id = 'strategy-1';
  readonly name = 'Asymmetric Spike Hunter';
  readonly description =
    'Trades validated Boom/Crash structure, survives the bleed, and exits on the asymmetric spike.';

  enabled = false;
  config: SpikeHunterConfig;

  private ctx: StrategyContext;
  private state: SetupState = 'IDLE';
  private message = 'Idle — awaiting market data.';
  private activeZone: Zone | null = null;
  private distanceToZone: number | null = null;
  private entriesToday = 0;
  private spikesCaptured = 0;
  private lastSignalAt: number | null = null;
  private lastExitAt = 0;

  /** Recent tick deltas, used to validate that a spike is statistically real. */
  private recentDeltas: number[] = [];
  /**
   * Monotonic tick counter for the structure-refresh throttle.
   *
   * This must be its own counter, not `recentDeltas.length % 10`: the delta
   * buffer is capped at MAX_RECENT_DELTAS, so once it fills, `length % 10`
   * stops advancing and zones would never refresh again. It also never fired
   * on the first tick, which left the strategy IDLE on a fresh page load.
   */
  private ticksSinceZoneRefresh = 0;
  /** Positions opened by *this* strategy. */
  private owned = new Set<string>();
  /** Per-contract trailing bookkeeping. */
  private trail = new Map<string, { bars: number; armed: boolean }>();
  /** Entry price per contract for the hard stop. */
  private entryPrice = new Map<string, number>();
  /** Last processed candle time per timeframe, to dedupe tick-driven updates. */
  private lastCandleTime = new Map<Timeframe, number>();

  constructor(config: Partial<SpikeHunterConfig>, ctx: StrategyContext) {
    this.config = { ...DEFAULT_SPIKE_CONFIG, ...config };
    this.ctx = ctx;
  }

  // ────────────────────────────────────────────────────────────── lifecycle ──

  updateConfig(patch: Partial<SpikeHunterConfig>): void {
    this.config = { ...this.config, ...patch };
    if (patch.symbol && patch.symbol !== this.config.symbol) this.reset();
  }

  reset(): void {
    this.state = 'IDLE';
    this.message = 'Reset — rebuilding structure.';
    this.activeZone = null;
    this.distanceToZone = null;
    this.recentDeltas = [];
    this.ticksSinceZoneRefresh = 10;
    this.owned.clear();
    this.trail.clear();
    this.entryPrice.clear();
    this.lastCandleTime.clear();
    this.lastExitAt = 0;
  }

  getStatus(): StrategyStatus {
    return {
      id: this.id,
      state: this.enabled ? this.state : 'PAUSED',
      message: this.message,
      activeZone: this.activeZone,
      distanceToZone: this.distanceToZone,
      entriesToday: this.entriesToday,
      spikesCaptured: this.spikesCaptured,
      lastSignalAt: this.lastSignalAt,
      allowedDirection: this.allowedDirection(),
    };
  }

  /**
   * Resolve the configured side against the instrument's natural bias.
   *
   * `auto` follows the spike (Boom up, Crash down). An explicit side is
   * honoured as-is — the operator is never locked out — but `usesNaturalBias`
   * below tells the rest of the strategy whether the spike edges still apply.
   */
  allowedDirection(): TradeDirection {
    return resolveDirection(this.config.symbol, this.config.direction);
  }

  /** True when the configured side matches the instrument's spike direction. */
  usesNaturalBias(): boolean {
    return this.allowedDirection() === naturalDirection(this.config.symbol);
  }

  // ───────────────────────────────────────────────────────────── tick flow ──

  async onTick(tick: Tick, market: MarketState): Promise<void> {
    if (!this.enabled) return;
    if (tick.symbol !== this.config.symbol) return;

    if (tick.change !== 0) {
      this.recentDeltas.push(tick.change);
      if (this.recentDeltas.length > MAX_RECENT_DELTAS) {
        this.recentDeltas = this.recentDeltas.slice(-MAX_RECENT_DELTAS);
      }
    }

    // 1. Risk management always runs first — never let a tick pass unmanaged.
    await this.manageOpenTrades(tick);

    // 2. Structure refresh, throttled to once per 10 ticks. The first tick
    //    always refreshes so structure appears immediately after a load.
    if (this.ticksSinceZoneRefresh >= 10) {
      this.ticksSinceZoneRefresh = 0;
      this.refreshZones(market);
    } else {
      this.ticksSinceZoneRefresh += 1;
    }

    // 3. Entry evaluation is skipped while a position is open at max capacity.
    const open = this.openPositions();
    if (open.length >= Math.max(1, this.config.maxConcurrentTrades)) {
      this.setState('IN_POSITION', `${open.length}/${this.config.maxConcurrentTrades} position(s) open — managing risk.`);
      return;
    }

    if (Date.now() - this.lastExitAt < this.config.cooldownSeconds * 1000) {
      const remaining = Math.ceil((this.config.cooldownSeconds * 1000 - (Date.now() - this.lastExitAt)) / 1000);
      this.setState('COOLDOWN', `Cooldown active — re-arming in ${remaining}s.`);
      return;
    }

    this.evaluateSetup(tick);
  }

  async onCandle(candle: Candle, timeframe: Timeframe): Promise<void> {
    if (!this.enabled) return;
    const seen = this.lastCandleTime.get(timeframe) ?? 0;
    if (candle.time <= seen) return;
    this.lastCandleTime.set(timeframe, candle.time);

    // Trailing rule: count bars elapsed since the spike on the execution TF.
    for (const [contractId, t] of this.trail) {
      if (!t.armed) continue;
      t.bars += 1;
      if (t.bars >= this.config.trailCandles) {
        this.trail.delete(contractId);
        await this.closeTrade(contractId, `Trail complete (${this.config.trailCandles} candles)`);
      }
    }
  }

  async onHeartbeat(): Promise<void> {
    if (!this.enabled) return;
    // Recover owned-position tracking after a reload or reconnect.
    for (const pos of this.openPositions()) {
      if (pos.strategyId === this.id && !this.owned.has(pos.contractId)) {
        this.owned.add(pos.contractId);
        if (!this.entryPrice.has(pos.contractId)) this.entryPrice.set(pos.contractId, pos.entrySpot);
      }
    }
    // Drop tracking for positions that vanished (closed elsewhere, e.g. Kill All).
    for (const id of [...this.owned]) {
      if (!this.openPositions().some((p) => p.contractId === id)) {
        this.owned.delete(id);
        this.trail.delete(id);
        this.entryPrice.delete(id);
      }
    }
  }

  // ────────────────────────────────────────────────────────────── structure ──

  private refreshZones(market: MarketState): void {
    const { zoneLookbackBars, zoneBufferPips, minZoneTouches, symbol } = this.config;
    const m15 = market.candles[900] ?? [];
    const m5 = market.candles[300] ?? [];
    const source = m15.length >= 20 ? m15 : m5;
    const timeframe: Timeframe = m15.length >= 20 ? 900 : 300;
    if (source.length < 12) {
      this.setState('WATCHING', 'Collecting structure — need more candles.');
      return;
    }

    const window = source.slice(-zoneLookbackBars);
    const swings = findSwings(window, 2);
    const pipSize = INSTRUMENTS[symbol].pipSize;
    const buffer = pointsToPrice(zoneBufferPips, pipSize);

    // Structure follows the side actually being traded: buying means buying
    // support, selling means selling resistance. This keeps a fade (selling
    // Boom) hunting the right levels instead of the ones it would buy.
    const isLong = this.allowedDirection() === 'BUY';
    const zones = buildStructureZones(swings, window, { buffer, pipSize, timeframe, minZoneTouches });
    const wanted: Zone['kind'] = isLong ? 'support' : 'resistance';
    const directional = zones.filter((z) => z.kind === wanted);

    if (!directional.length) {
      this.activeZone = null;
      this.distanceToZone = null;
      this.setState('WATCHING', `No validated ${wanted} zone in the last ${window.length} bars.`);
      return;
    }

    const price = market.lastTick?.quote ?? window[window.length - 1].close;
    // Long: nearest support *below* price. Short: nearest resistance *above*.
    const candidates = directional
      .filter((z) => (isLong ? z.price <= price + z.buffer : z.price >= price - z.buffer))
      .sort((a, b) => (isLong ? b.price - a.price : a.price - b.price));

    const zone = candidates[0] ?? directional.sort((a, b) => b.touches - a.touches)[0];
    this.activeZone = zone;

    const distancePoints = roundTo(Math.abs(price - zone.price) / 0.01, 1);
    // Distance is measured to the near edge of the buffer, not the centre.
    const edge = isLong ? zone.high : zone.low;
    const edgeDistance = roundTo(Math.abs(price - edge) / 0.01, 1);
    this.distanceToZone = edgeDistance;

    if (edgeDistance <= zoneBufferPips) {
      this.setState('ARMED', `${zone.kind} @ ${zone.price.toFixed(2)} validated (${zone.touches} touches). Price ${edgeDistance < 1 ? 'at' : `${edgeDistance.toFixed(0)} pts from`} zone — armed.`);
    } else {
      this.setState('WATCHING', `Watching ${zone.kind} @ ${zone.price.toFixed(2)} — ${distancePoints.toFixed(0)} pts away, ${zone.touches} touches.`);
    }
  }

  // ──────────────────────────────────────────────────────────────── entries ──

  private evaluateSetup(tick: Tick): void {
    const zone = this.activeZone;
    if (!zone) return;

    const price = tick.quote;
    const isLong = this.allowedDirection() === 'BUY';

    // Re-arm only when we are genuinely at the zone, not merely near it.
    const inZone = price >= zone.low && price <= zone.high;
    const reclaiming = isLong
      ? price > zone.low && price < zone.high + zone.buffer
      : price < zone.high && price > zone.low - zone.buffer;

    if (!inZone && !reclaiming) {
      if (this.state === 'ARMED') this.setState('WATCHING', 'Price left the zone — standing down.');
      return;
    }

    if (this.state !== 'ARMED') {
      this.setState('ARMED', `${zone.kind} @ ${zone.price.toFixed(2)} in range — evaluating entry.`);
    }

    const gate = this.ctx.isTradingAllowed();
    if (!gate.allowed) {
      this.message = `Armed, but trading blocked: ${gate.reason}`;
      return;
    }

    // One signal = `contractsPerSignal` contracts, fired back to back. Each is a
    // separate contract with its own stop, so they scale the position without
    // turning the whole thing into one all-or-nothing order.
    const batch = this.clampBatchSize();
    // Fire and forget; executeEntry guards against duplicate in-flight orders.
    void this.enterBatch(batch, `${zone.kind} @ ${zone.price.toFixed(2)} (${zone.touches} touches)`);
  }

  /** Contracts per signal, clamped to the slots still available. */
  private clampBatchSize(): number {
    const configured = Math.max(1, Math.round(this.config.contractsPerSignal));
    const free = Math.max(1, this.config.maxConcurrentTrades) - this.openPositions().length;
    return Math.max(0, Math.min(configured, free));
  }

  /**
   * Open a batch of contracts for one signal.
   *
   * Entries are sequential on purpose: the exchange assigns contract ids one at
   * a time, and firing them in parallel makes it impossible to attribute a
   * rejection to a specific slot. A failure stops the batch — there is no point
   * asking for slots 3-5 after slot 2 was refused for margin.
   */
  private async enterBatch(count: number, reason: string): Promise<void> {
    if (count <= 0) return;
    for (let i = 0; i < count; i += 1) {
      const position = await this.executeEntry({
        symbol: this.config.symbol,
        direction: this.allowedDirection(),
        stake: this.config.stake,
        stopLossTicks: this.config.stopLossTicks,
        // Spike capture is only meaningful on the instrument's own spike. A
        // counter-direction trade falls back to the take-profit cap instead.
        takeProfitTicks: this.usesNaturalBias()
          ? this.config.spikeThresholdPips
          : this.config.takeProfitTicks,
        strategyId: this.id,
        reason: count > 1 ? `${reason} · ${i + 1}/${count}` : reason,
        multiplier: this.ctx.getMultiplier?.() ?? 100,
      });
      if (!position) break;
    }
    if (count > 1) {
      this.ctx.log('STRAT1', `Signal fired ${count} contracts — ${this.openPositions().length}/${this.config.maxConcurrentTrades} slots now open.`);
    }
  }

  async executeEntry(params: EntryParams): Promise<OpenPosition | null> {
    if (!this.enabled) return null;
    const open = this.openPositions();
    if (open.length >= Math.max(1, this.config.maxConcurrentTrades)) {
      this.ctx.log('STRAT1', `Entry skipped — max concurrent trades reached (${open.length}).`);
      return null;
    }
    try {
      const position = await this.ctx.executeEntry({
        ...params,
        multiplier: params.multiplier ?? this.ctx.getMultiplier?.() ?? 100,
      });
      if (!position) return null;
      this.owned.add(position.contractId);
      this.entryPrice.set(position.contractId, position.entrySpot);
      this.entriesToday += 1;
      this.lastSignalAt = position.boughtAt;
      this.setState('IN_POSITION', `In position ${position.contractId} — ${params.reason}`);
      this.ctx.log(
        'STRAT1',
        `Entered ${params.direction} ${params.symbol} @ ${position.entrySpot.toFixed(2)} — hard stop ${params.stopLossTicks} pts.`,
      );
      return position;
    } catch (err) {
      this.ctx.log('ERROR', `Order rejected: ${(err as Error).message}`);
      this.setState('ARMED', `Order rejected — ${(err as Error).message}`);
      return null;
    }
  }

  // ───────────────────────────────────────────────────────── risk management ──

  private openPositions(): OpenPosition[] {
    return this.ctx.getOpenPositions();
  }

  /**
   * Positions this strategy is responsible for.
   *
   * Manually-opened counter-direction trades are deliberately excluded: their
   * exits must not be driven by spike rules that only make sense on the
   * instrument's natural side, and their results must not be counted as spikes
   * captured. They still appear in the ledger and can be closed by hand.
   */
  private ownedPositions(): OpenPosition[] {
    return this.openPositions().filter(
      (p) => (p.strategyId === this.id || this.owned.has(p.contractId)) && !p.manualDirection,
    );
  }

  async manageOpenTrades(tick?: Tick): Promise<void> {
    const positions = this.ownedPositions();
    if (!positions.length) return;

    const lastTick = tick ?? null;

    for (const pos of positions) {
      if (pos.closing) continue;
      const entry = this.entryPrice.get(pos.contractId) ?? pos.entrySpot;
      const price = lastTick && lastTick.symbol === pos.symbol ? lastTick.quote : pos.currentSpot;
      const signed = priceDeltaToPoints(price - entry);
      // Profitable excursion is positive for a BUY, inverted for a SELL.
      const favourable = pos.direction === 'BUY' ? signed : -signed;
      const adverse = -favourable;

      // 1. Hard stop — "15-tick hard exit". This is a market close via API, not
      //    just a Deriv-side stop order, so it fires on the raw tick feed.
      if (adverse >= this.config.stopLossTicks) {
        await this.closeTrade(
          pos.contractId,
          `Hard stop: ${adverse.toFixed(1)} pts adverse (limit ${this.config.stopLossTicks})`,
          price,
        );
        continue;
      }

      // 2. Spike capture — a single-tick move beyond the threshold.
      //
      // Only meaningful on the instrument's natural side. A counter-direction
      // trade (e.g. selling Boom) would otherwise "capture" the very spike it
      // is positioned against, booking a win on a losing move.
      const tickDelta = lastTick ? lastTick.change : 0;
      const spikeMove = pos.direction === 'BUY' ? tickDelta : -tickDelta;
      const spikeApplies = pos.direction === naturalDirection(pos.symbol);
      if (spikeApplies && !pos.spikeCaptured && lastTick && spikeMove >= this.config.spikeThresholdPips) {
        this.spikesCaptured += 1;
        this.ctx.updatePosition(pos.contractId, { spikeCaptured: true, breakevenArmed: true });
        this.ctx.log(
          'STRAT1',
          `[SPIKE DETECTED] Net pip gain: +${favourable.toFixed(2)} (tick +${spikeMove.toFixed(2)} pts) on ${pos.contractId}.`,
        );
        if (this.config.closeOnSpike) {
          await this.closeTrade(pos.contractId, `Spike captured: +${favourable.toFixed(2)} pts`, price);
          continue;
        }
        // Otherwise arm the trailing rule and protect the gain.
        this.trail.set(pos.contractId, { bars: 0, armed: true });
        this.setState('IN_POSITION', `Spike captured on ${pos.contractId} — trailing ${this.config.trailCandles} candles.`);
      }

      // 3. Breakeven — once favourable excursion passes the configured level,
      //    lock the stop at entry + 1 tick in the trade's favour.
      if (!pos.breakevenArmed && favourable >= this.config.breakevenTicks) {
        this.ctx.updatePosition(pos.contractId, { breakevenArmed: true });
        this.ctx.log(
          'STRAT1',
          `Breakeven armed on ${pos.contractId}: +${favourable.toFixed(1)} pts (threshold ${this.config.breakevenTicks}).`,
        );
      }

      // 4. Breakeven enforcement — if armed and price returns to entry+1t, exit.
      if (pos.breakevenArmed) {
        const buffer = 1 * 0.01;
        const atBreakeven = pos.direction === 'BUY' ? price <= entry + buffer : price >= entry - buffer;
        if (atBreakeven && favourable < this.config.breakevenTicks) {
          if (this.config.closeOnSpike || pos.spikeCaptured) {
            await this.closeTrade(pos.contractId, 'Breakeven stop touched', price);
            continue;
          }
        }
      }

      // 5. Optional take-profit cap.
      if (this.config.takeProfitTicks > 0 && favourable >= this.config.takeProfitTicks) {
        await this.closeTrade(pos.contractId, `Take profit: +${favourable.toFixed(1)} pts`, price);
        continue;
      }

      if (favourable > pos.peakFavourable) {
        this.ctx.updatePosition(pos.contractId, { peakFavourable: favourable });
      }
    }
  }

  private async closeTrade(contractId: string, reason: string, expectedPrice?: number): Promise<void> {
    const pos = this.openPositions().find((p) => p.contractId === contractId);
    if (!pos || pos.closing) return;
    this.ctx.updatePosition(contractId, { closing: true });
    this.ctx.log('STRAT1', `Exit ${contractId}: ${reason}`);
    try {
      await this.ctx.closePosition(contractId, reason, expectedPrice);
      this.lastExitAt = Date.now();
      this.setState('COOLDOWN', `Exited ${contractId}. ${reason}`);
    } catch (err) {
      this.ctx.updatePosition(contractId, { closing: false });
      this.ctx.log('ERROR', `Failed to close ${contractId}: ${(err as Error).message}`);
    } finally {
      this.owned.delete(contractId);
      this.trail.delete(contractId);
      this.entryPrice.delete(contractId);
    }
  }

  private setState(state: SetupState, message: string): void {
    if (this.state !== state) {
      if (state === 'ARMED') this.ctx.log('STRAT1', message);
    }
    this.state = state;
    this.message = message;
  }
}
