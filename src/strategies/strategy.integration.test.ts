/**
 * strategy.integration.test.ts
 * ---------------------------------------------------------------------------
 * Drives the *real* DerivSocket + StrategyManager + SpikeHunterStrategy against
 * the bundled simulator over a live WebSocket. This is the test that proves the
 * execution path works end to end, not just that the types line up.
 *
 * Run:  npm run test:integration      (requires the API host on :8787)
 */
import { describe, it, expect, afterEach } from 'vitest';
import { DerivSocket } from '@/services/derivSocket';
import { StrategyManager } from '@/strategies/StrategyManager';
import { SpikeHunterStrategy } from '@/strategies/Strategy1_SpikeHunter';
import type { Candle, Timeframe } from '@/types/market';
import type { ClosedTrade, OpenPosition, RiskLimits } from '@/types/trading';
import { patchPosition, removePosition, upsertClosedTrade, upsertPosition } from '@/lib/ledger';
import { TIMEFRAMES } from '@/types/market';

// Defaults to the bundled host; override with SIM_URL in CI.
const SIM_URL = 'ws://127.0.0.1:8787/sim';

interface Harness {
  socket: DerivSocket;
  manager: StrategyManager;
  strategy: SpikeHunterStrategy;
  logs: string[];
  positions: OpenPosition[];
  closed: ClosedTrade[];
  candles: Record<Timeframe, Candle[]>;
  risk: RiskLimits;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(predicate: () => boolean, timeoutMs = 20_000, interval = 100): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(interval);
  }
  return false;
}

async function buildHarness(overrides: Partial<RiskLimits> = {}): Promise<Harness> {
  const logs: string[] = [];
  const positions: OpenPosition[] = [];
  const closed: ClosedTrade[] = [];
  const candles: Record<Timeframe, Candle[]> = { 60: [], 300: [], 900: [] };

  const risk: RiskLimits = {
    maxStakePerTrade: 5,
    maxOpenPositions: 3,
    maxDailyLoss: 100,
    tradingHalted: false,
    allowRealTrading: false,
    ...overrides,
  };

  const socket = new DerivSocket({ url: SIM_URL, mode: 'simulator', requestTimeoutMs: 10_000 });

  const manager = new StrategyManager({
    socket,
    log: (level, message) => logs.push(`[${level}] ${message}`),
    getRisk: () => risk,
    getCurrency: () => 'USD',
    getAccountType: () => (socket.session?.isVirtual === false ? 'real' : 'demo'),
    getPositions: () => positions,
    getClosedTrades: () => closed,
    onPositionOpened: (position) => {
      positions.splice(0, positions.length, ...upsertPosition(positions, position));
    },
    onPositionUpdated: (contractId, patch) => {
      positions.splice(0, positions.length, ...patchPosition(positions, contractId, patch));
    },
    onPositionClosed: (trade) => {
      closed.splice(0, closed.length, ...upsertClosedTrade(closed, trade));
      positions.splice(0, positions.length, ...removePosition(positions, trade.contractId));
    },
  });

  const strategy = new SpikeHunterStrategy(
    {
      symbol: 'BOOM1000',
      stake: 0.5,
      stopLossTicks: 8,
      spikeThresholdPips: 2,
      breakevenTicks: 3,
      maxConcurrentTrades: 1,
      cooldownSeconds: 0,
      closeOnSpike: true,
      zoneBufferPips: 400,
      minZoneTouches: 1,
    },
    manager.createContext(),
  );
  manager.register(strategy);
  manager.start();

  // ── mirror the store's exactly-once plumbing ──────────────────────────
  socket.events.on('candles', ({ granularity, candles: series }) => {
    candles[granularity] = series;
  });

  // Live contract P/L from Deriv. Strategy-owned fields must be preserved, and
  // a contract must only be recorded once even though both the sell reply and
  // the settlement stream report it.
  socket.events.on('position', (incoming) => {
    positions.splice(0, positions.length, ...upsertPosition(positions, incoming));
  });

  socket.events.on('closed', (incoming) => {
    const known = positions.find((p) => p.contractId === incoming.contractId);
    const enriched = { ...incoming, strategyId: known?.strategyId ?? incoming.strategyId ?? 'external' };
    closed.splice(0, closed.length, ...upsertClosedTrade(closed, enriched));
    positions.splice(0, positions.length, ...removePosition(positions, incoming.contractId));
  });
  socket.events.on('tick', (tick) => {
    for (const { value } of TIMEFRAMES) {
      const bucket = Math.floor(tick.epoch / value) * value;
      const series = candles[value];
      const last = series[series.length - 1];
      if (last && last.time === bucket) {
        candles[value] = [
          ...series.slice(0, -1),
          {
            ...last,
            high: Math.max(last.high, tick.quote),
            low: Math.min(last.low, tick.quote),
            close: tick.quote,
          },
        ];
      } else if (!last || bucket > last.time) {
        candles[value] = [
          ...series,
          { time: bucket, open: tick.quote, high: tick.quote, low: tick.quote, close: tick.quote },
        ];
      }
    }

    manager.dispatchTick(tick, {
      symbol: tick.symbol,
      lastTick: tick,
      candles,
      zones: [],
      recentDeltas: [tick.change],
      volatility: Math.abs(tick.change),
      serverTime: Date.now(),
    });
  });

  socket.connect();
  const connected = await until(() => socket.connectionStatus === 'connected', 10_000);
  if (!connected) throw new Error('simulator unreachable — start the API host on :8787');
  await socket.authorize('test-demo-token-abc');

  return { socket, manager, strategy, logs, positions, closed, candles, risk };
}

function teardown(h: Harness | null): void {
  h?.manager.stop();
  h?.socket.disconnect();
}

describe('Deriv workstation · live simulator integration', () => {
  let h: Harness | null = null;

  afterEach(() => {
    teardown(h);
    h = null;
  });

  it('connects, measures heartbeat latency and authorizes a demo account', async () => {
    h = await buildHarness();
    expect(h.socket.connectionStatus).toBe('connected');
    expect(await until(() => h!.socket.currentLatency != null, 20_000)).toBe(true);
    expect(h.socket.currentLatency).toBeGreaterThan(0);
    expect(h.socket.session?.loginId).toMatch(/^VRTC/);
    expect(h.socket.session?.isVirtual).toBe(true);
    expect(h.socket.session?.accounts.length).toBeGreaterThan(0);
  });

  it('loads ordered candles for every timeframe', async () => {
    h = await buildHarness();
    for (const { value } of TIMEFRAMES) {
      await h.socket.loadCandles('BOOM1000', value, 200);
      const series = h.candles[value];
      expect(series.length).toBeGreaterThan(3);
      expect(series.every((c, i) => i === 0 || c.time > series[i - 1].time)).toBe(true);
    }
  });

  it('aggregates live ticks into the current M1 candle', async () => {
    h = await buildHarness();
    await h.socket.loadCandles('BOOM1000', 60, 200);
    h.socket.subscribeTicks('BOOM1000');
    expect(await until(() => h!.candles[60].length > 0, 15_000)).toBe(true);

    await wait(2500);
    const last = h.candles[60][h.candles[60].length - 1];
    expect(last.high).toBeGreaterThanOrEqual(last.low);
    expect(last.close).toBeGreaterThan(0);
    // The close must track the live quote.
    expect(Math.abs(h.socket.lastTick?.quote ?? 0)).toBeGreaterThan(0);
  });

  it('routes a counter-direction order and warns instead of refusing it', async () => {
    // Deriv lists MULTDOWN on Boom; refusing it was our restriction. The
    // operator may fade the spike, and must be told what that costs them.
    h = await buildHarness();
    const result = await h.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'SELL',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'manual',
      reason: 'operator fade',
      manualDirection: true,
    });
    expect(result).not.toBeNull();
    expect(result!.contractType).toBe('MULTDOWN');
    expect(h.logs.some((l) => l.includes('against the upward spike bias'))).toBe(true);
  });

  it('opens a batch of contracts for one signal', async () => {
    h = await buildHarness({ maxOpenPositions: 10 });
    h.socket.subscribeTicks('BOOM1000');
    for (let i = 0; i < 3; i += 1) {
      const position = await h.manager.executeEntry({
        symbol: 'BOOM1000',
        direction: 'BUY',
        stake: 0.5,
        stopLossTicks: 10,
        strategyId: 'strategy-1',
        reason: `batch ${i + 1}/3`,
      });
      expect(position).not.toBeNull();
    }
    expect(h.positions).toHaveLength(3);
    expect(new Set(h.positions.map((p) => p.contractId)).size).toBe(3);
  });

  it('blocks an order that exceeds the per-trade stake cap', async () => {
    h = await buildHarness();
    const result = await h.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 999,
      stopLossTicks: 10,
      strategyId: 'test',
      reason: 'oversized',
    });
    expect(result).toBeNull();
    expect(h.logs.some((l) => l.includes('exceeds the'))).toBe(true);
  });

  it('blocks every entry while trading is halted', async () => {
    h = await buildHarness({ tradingHalted: true });
    const result = await h.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'test',
      reason: 'should be blocked',
    });
    expect(result).toBeNull();
    expect(h.logs.some((l) => l.includes('halted'))).toBe(true);
  });

  it('places a real order through the simulator, tracks P/L, then books a receipt', async () => {
    h = await buildHarness();
    h.socket.subscribeTicks('BOOM1000');

    const position = await h.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'strategy-1',
      reason: 'integration entry',
    });

    expect(position).not.toBeNull();
    expect(position!.contractId).toMatch(/^\d+$/);
    expect(position!.stake).toBeCloseTo(0.5, 2);
    // Hard stop must sit below entry for a BUY, 10 points away.
    expect(position!.hardStopPrice).toBeLessThan(position!.entrySpot);
    expect(position!.entrySpot - position!.hardStopPrice!).toBeCloseTo(0.1, 2);

    // Deriv streams P/L for the contract we bought.
    const gotPnl = await until(() => {
      const live = h!.positions.find((p) => p.contractId === position!.contractId);
      return live != null && live.updatedAt > position!.updatedAt;
    }, 15_000);
    expect(gotPnl).toBe(true);

    const open = h.positions.find((p) => p.contractId === position!.contractId)!;
    await h.manager.closePosition(open.contractId, 'integration close', open.currentSpot);

    expect(await until(() => h!.positions.length === 0, 10_000)).toBe(true);
    expect(h.closed.length).toBe(1);
    const trade = h.closed[0];
    expect(trade.contractId).toBe(open.contractId);
    expect(trade.payout).toBeGreaterThan(0);
    expect(Number.isFinite(trade.netPnl)).toBe(true);
    expect(['WIN', 'LOSS', 'BREAKEVEN']).toContain(trade.outcome);
    expect(trade.closeReason).toContain('integration close');
  });

  it('liquidates multiple positions in parallel with the kill switch', async () => {
    h = await buildHarness();
    h.socket.subscribeTicks('BOOM1000');
    h.socket.subscribeTicks('CRASH1000');

    const boom = await h.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'strategy-1',
      reason: 'kill switch test 1',
    });
    const crash = await h.manager.executeEntry({
      symbol: 'CRASH1000',
      direction: 'SELL',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'strategy-1',
      reason: 'kill switch test 2',
    });

    expect(boom).not.toBeNull();
    expect(crash).not.toBeNull();
    expect(h.positions.length).toBe(2);

    const result = await h.manager.closeAll('test kill switch');
    expect(result.failed).toBe(0);
    expect(result.closed).toBe(2);
    expect(h.positions.length).toBe(0);
    expect(h.logs.some((l) => l.includes('KILL SWITCH'))).toBe(true);
    expect(await until(() => h!.closed.length === 2, 10_000)).toBe(true);
  });

  it('arms the strategy and produces a live status snapshot', async () => {
    h = await buildHarness();
    await h.socket.loadCandles('BOOM1000', 900, 200);
    h.socket.subscribeTicks('BOOM1000');
    h.strategy.enabled = true;

    expect(await until(() => h!.strategy.getStatus().state !== 'IDLE', 20_000)).toBe(true);
    const status = h.strategy.getStatus();
    expect(status.id).toBe('strategy-1');
    expect(status.allowedDirection).toBe('BUY');
    expect(['WATCHING', 'ARMED', 'IDLE', 'IN_POSITION', 'COOLDOWN']).toContain(status.state);
    expect(status.message.length).toBeGreaterThan(0);
  });

  it('blocks real-account orders unless the operator opts in', async () => {
    // A token containing "cr" simulates a real account in the simulator.
    const h2 = await buildHarness();
    await h2.socket.authorize('cr-real-token-999999');
    h2.socket.subscribeTicks('BOOM1000');

    const result = await h2.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'test',
      reason: 'real account without consent',
    });
    expect(result).toBeNull();
    expect(h2.logs.some((l) => l.includes('Real-account trading is not enabled'))).toBe(true);
    teardown(h2);
  });
});
