/**
 * StrategyManager.ts
 * ---------------------------------------------------------------------------
 * Owns the trading loop's *decision* side: it fans market data out to every
 * registered strategy, provides the execution context they call back into, and
 * enforces risk limits at the single point where orders are routed.
 *
 * Adding Strategy 2 = implement ITradingStrategy + `manager.register(strategy)`.
 */
import type { Candle, SymbolCode, Tick, Timeframe } from '@/types/market';
import type {
  EntryParams,
  OpenPosition,
  ClosedTrade,
  RiskLimits,
  TradeDirection,
} from '@/types/trading';
import type { ITradingStrategy, MarketState, StrategyContext } from '@/types/strategy';
import { DerivSocket } from '@/services/derivSocket';
import { roundTo } from '@/lib/indicators';

export interface StrategyManagerOptions {
  socket: DerivSocket;
  log: (level: 'INFO' | 'AUTH' | 'TICK' | 'STRAT1' | 'ORDER' | 'RISK' | 'ERROR' | 'SYSTEM', message: string) => void;
  /** Live risk state, provided by the store so limits follow account switches. */
  getRisk: () => RiskLimits;
  getCurrency: () => string;
  getAccountType: () => 'demo' | 'real';
  /** Called whenever the manager mutates its position ledger. */
  onPositionOpened: (position: OpenPosition) => void;
  onPositionUpdated: (contractId: string, patch: Partial<OpenPosition>) => void;
  onPositionClosed: (trade: ClosedTrade) => void;
  getPositions: () => OpenPosition[];
  getClosedTrades: () => ClosedTrade[];
  /** Multiplier applied to multiplier contracts. Defaults to 100. */
  getMultiplier?: () => number;
}

export class StrategyManager {
  private strategies = new Map<string, ITradingStrategy>();
  private opts: StrategyManagerOptions;
  private socket: DerivSocket;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  /** Guards against duplicate entries racing on the same tick. */
  private inFlight = new Set<string>();
  /** Contract ids with a close request in flight — prevents double sells. */
  private closingNow = new Set<string>();
  private lastMarket: MarketState | null = null;

  constructor(opts: StrategyManagerOptions) {
    this.opts = opts;
    this.socket = opts.socket;
  }

  register(strategy: ITradingStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  get<T extends ITradingStrategy>(id: string): T | undefined {
    return this.strategies.get(id) as T | undefined;
  }

  list(): ITradingStrategy[] {
    return [...this.strategies.values()];
  }

  start(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const s of this.strategies.values()) {
        if (!s.enabled) continue;
        void s.onHeartbeat().catch((err: Error) => this.opts.log('ERROR', `Heartbeat failed: ${err.message}`));
      }
    }, 1000);
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  // ────────────────────────────────────────────────────── market dispatch ──

  dispatchTick(tick: Tick, market: MarketState): void {
    this.lastMarket = market;
    for (const strategy of this.strategies.values()) {
      if (!strategy.enabled) continue;
      // Never let one strategy's throw kill the tick loop.
      void strategy.onTick(tick, market).catch((err: Error) => {
        this.opts.log('ERROR', `[${strategy.id}] onTick failed: ${err.message}`);
      });
    }
  }

  dispatchCandle(candle: Candle, timeframe: Timeframe): void {
    for (const strategy of this.strategies.values()) {
      if (!strategy.enabled) continue;
      void strategy.onCandle(candle, timeframe).catch((err: Error) => {
        this.opts.log('ERROR', `[${strategy.id}] onCandle failed: ${err.message}`);
      });
    }
  }

  get marketState(): MarketState | null {
    return this.lastMarket;
  }

  // ─────────────────────────────────────────────────────── execution core ──

  /** Risk + direction gates every order passes through. */
  private validateEntry(params: EntryParams): { ok: true } | { ok: false; reason: string } {
    const risk = this.opts.getRisk();
    const accountType = this.opts.getAccountType();
    const open = this.opts.getPositions();

    if (risk.tradingHalted) return { ok: false, reason: 'Trading is halted by the kill switch.' };
    if (accountType === 'real' && !risk.allowRealTrading) {
      return { ok: false, reason: 'Real-account trading is not enabled for this session.' };
    }
    if (params.stake <= 0) return { ok: false, reason: 'Stake must be greater than zero.' };
    if (params.stake > risk.maxStakePerTrade) {
      return { ok: false, reason: `Stake ${params.stake} exceeds the ${risk.maxStakePerTrade} per-trade cap.` };
    }
    // Per-strategy slots and the account-wide cap are separate limits: the
    // strategy's own `maxConcurrentTrades` is enforced by the strategy, so a
    // batch of contracts is checked against the account cap here.
    if (risk.maxOpenPositions > 0 && open.length >= risk.maxOpenPositions) {
      return { ok: false, reason: `Max open positions (${risk.maxOpenPositions}) reached.` };
    }

    const dailyPnl = this.opts.getClosedTrades().reduce((acc, t) => acc + t.netPnl, 0);
    if (risk.maxDailyLoss > 0 && dailyPnl <= -risk.maxDailyLoss) {
      return { ok: false, reason: `Daily loss cap of ${risk.maxDailyLoss} reached (${dailyPnl.toFixed(2)}).` };
    }

    // Direction is the operator's call.
    //
    // The exchange accepts both MULTUP and MULTDOWN on Boom and Crash alike, so
    // locking the desk to one side was our restriction, not Deriv's. It is
    // logged rather than blocked: trading against the spike means fighting the
    // asymmetry Strategy 1 is built on, which the operator should see clearly.
    const natural: TradeDirection = params.symbol.startsWith('BOOM') ? 'BUY' : 'SELL';
    if (params.direction !== natural) {
      this.opts.log(
        'RISK',
        `${params.direction} ${params.symbol} is against the ${natural === 'BUY' ? 'upward' : 'downward'} spike bias — routing anyway (operator choice).`,
      );
    }

    if (open.some((p) => p.symbol === params.symbol && p.closing)) {
      return { ok: false, reason: 'A position on this symbol is currently closing.' };
    }

    return { ok: true };
  }

  async executeEntry(params: EntryParams): Promise<OpenPosition | null> {
    // A batch opens contracts one at a time; this guard only stops two *ticks*
    // racing each other into the same signal, which is what produced duplicate
    // contracts before.
    const key = `${params.symbol}:${params.strategyId}`;
    if (this.inFlight.has(key)) {
      this.opts.log('RISK', `Duplicate entry suppressed for ${params.symbol}.`);
      return null;
    }

    const check = this.validateEntry(params);
    if (!check.ok) {
      this.opts.log('RISK', `Entry blocked — ${check.reason}`);
      return null;
    }

    this.inFlight.add(key);
    const started = performance.now();
    try {
      const currency = this.opts.getCurrency();
      const multiplier = this.opts.getMultiplier?.() ?? 100;
      const proposal = await this.socket.getProposal({
        symbol: params.symbol,
        direction: params.direction,
        stake: params.stake,
        currency,
        multiplier,
        stopLoss: 0,
        takeProfit: 0,
      });

      const position = await this.socket.buy(proposal, params.stake);
      const enriched: OpenPosition = {
        ...position,
        entrySpot: position.entrySpot || proposal.spot,
        currentSpot: proposal.spot,
        stopLoss: DerivSocket.stopPriceFor(proposal.spot, params.direction, params.stopLossTicks),
        takeProfit:
          params.takeProfitTicks && params.takeProfitTicks > 0
            ? roundTo(
                params.direction === 'BUY'
                  ? proposal.spot + params.takeProfitTicks * 0.01
                  : proposal.spot - params.takeProfitTicks * 0.01,
                4,
              )
            : null,
        hardStopPrice: DerivSocket.stopPriceFor(proposal.spot, params.direction, params.stopLossTicks),
        strategyId: params.strategyId,
        multiplier,
        manualDirection: params.manualDirection ?? false,
      };

      this.opts.onPositionOpened(enriched);
      const latency = Math.round(performance.now() - started);
      this.opts.log(
        'ORDER',
        `${params.direction} ${params.symbol} executed — contract #${enriched.contractId} @ ${enriched.entrySpot.toFixed(2)}, stake ${params.stake.toFixed(2)} ${currency}, SL ${params.stopLossTicks} pts. Round trip ${latency}ms.`,
      );
      return enriched;
    } catch (err) {
      this.opts.log('ERROR', `Order failed: ${(err as Error).message}`);
      return null;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Route a close request and attribute the resulting receipt.
   *
   * `force` exists for the kill switch: closeAll marks every row as `closing`
   * up-front for instant UI feedback, which would otherwise make this method
   * skip the very positions it was asked to liquidate. Double-sell protection
   * therefore lives in `closingNow`, not in the UI-facing `closing` flag.
   */
  async closePosition(
    contractId: string,
    reason: string,
    expectedPrice?: number,
    force = false,
  ): Promise<void> {
    const position = this.opts.getPositions().find((p) => p.contractId === contractId);
    if (!position) {
      this.opts.log('ERROR', `Close ${contractId}: position not found in ledger.`);
      return;
    }
    if (this.closingNow.has(contractId)) return;
    if (!force && position.closing) return;

    this.closingNow.add(contractId);
    this.opts.onPositionUpdated(contractId, { closing: true });
    const started = performance.now();
    try {
      const priceAtSignal = expectedPrice ?? position.currentSpot;
      const result = await this.socket.sell(contractId, priceAtSignal);
      const latency = Math.round(performance.now() - started);

      // Realised P/L: Deriv reports profit on the settled contract; when we
      // only have `sold_for` we derive it from stake.
      const netPnl = roundTo(result.soldFor - position.stake, 2);
      const exitSpot = result.exitSpot || priceAtSignal;
      const slippage = roundTo((exitSpot - priceAtSignal) / 0.01, 2);

      const trade: ClosedTrade = {
        contractId,
        symbol: position.symbol,
        direction: position.direction,
        contractType: position.contractType,
        stake: position.stake,
        payout: roundTo(result.soldFor, 2),
        netPnl,
        entrySpot: position.entrySpot,
        exitSpot,
        openedAt: position.boughtAt,
        closedAt: Date.now(),
        outcome: netPnl > 0.005 ? 'WIN' : netPnl < -0.005 ? 'LOSS' : 'BREAKEVEN',
        slippagePoints: slippage,
        closeReason: reason,
        strategyId: position.strategyId,
        simulated: position.simulated,
      };

      this.opts.onPositionClosed(trade);
      this.opts.log(
        'ORDER',
        `Closed #${contractId} @ ${exitSpot.toFixed(2)} — net ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)}. ${reason}. Exec ${latency}ms.`,
      );
    } catch (err) {
      this.opts.onPositionUpdated(contractId, { closing: false });
      this.opts.log('ERROR', `Close ${contractId} failed: ${(err as Error).message}`);
      throw err;
    } finally {
      this.closingNow.delete(contractId);
    }
  }

  /**
   * KILL ALL — liquidates every open contract in parallel. Uses allSettled so
   * one failure can never block the others, and never awaits before firing.
   */
  async closeAll(reason = 'Manual kill-switch'): Promise<{ closed: number; failed: number }> {
    const positions = this.opts.getPositions();
    if (!positions.length) {
      this.opts.log('RISK', 'Kill switch: no open positions.');
      return { closed: 0, failed: 0 };
    }
    this.opts.log('RISK', `KILL SWITCH — liquidating ${positions.length} position(s) in parallel.`);

    // Mark everything closing immediately so the UI shows intent right away.
    for (const p of positions) this.opts.onPositionUpdated(p.contractId, { closing: true });

    const results = await Promise.allSettled(
      positions.map((p) => this.closePosition(p.contractId, reason, p.currentSpot, true)),
    );

    const failed = results.filter((r) => r.status === 'rejected').length;
    const closed = results.length - failed;
    this.opts.log(
      failed ? 'ERROR' : 'RISK',
      `Kill switch complete: ${closed} closed, ${failed} failed.`,
    );
    return { closed, failed };
  }

  /** Provide the context object strategies receive. */
  createContext(): StrategyContext {
    return {
      log: (level, message) => this.opts.log(level, message),
      executeEntry: (params) => this.executeEntry(params),
      closePosition: (contractId, reason, expectedPrice) => this.closePosition(contractId, reason, expectedPrice),
      updatePosition: (contractId, patch) => this.opts.onPositionUpdated(contractId, patch),
      getOpenPositions: () => this.opts.getPositions(),
      getClosedTrades: () => this.opts.getClosedTrades(),
      isTradingAllowed: () => {
        const risk = this.opts.getRisk();
        const accountType = this.opts.getAccountType();
        if (risk.tradingHalted) return { allowed: false, reason: 'kill switch active' };
        if (accountType === 'real' && !risk.allowRealTrading) {
          return { allowed: false, reason: 'real trading disabled' };
        }
        const dailyPnl = this.opts.getClosedTrades().reduce((acc, t) => acc + t.netPnl, 0);
        if (risk.maxDailyLoss > 0 && dailyPnl <= -risk.maxDailyLoss) {
          return { allowed: false, reason: 'daily loss cap reached' };
        }
        return { allowed: true };
      },
      now: () => Date.now(),
      getMultiplier: () => this.opts.getMultiplier?.() ?? 100,
    };
  }
}

export type { SymbolCode, Timeframe };
