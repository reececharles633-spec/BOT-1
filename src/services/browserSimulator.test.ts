// @vitest-environment jsdom
/**
 * Proves the in-browser transport is a faithful stand-in for the real socket.
 *
 * This is the path a Vercel deployment relies on: no WebSocket server exists
 * there, so if this suite passes, the hosted dashboard has live data, live P/L
 * and working order routing. The key assertions reuse the *real* DerivSocket and
 * StrategyManager — not a mock — so the transport is tested through the same
 * code the production UI runs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { BrowserSimulatorSocket } from './browserSimulator';
import { DerivSocket } from './derivSocket';
import { StrategyManager } from '@/strategies/StrategyManager';
import { SpikeHunterStrategy } from '@/strategies/Strategy1_SpikeHunter';
import { upsertClosedTrade, upsertPosition } from '@/lib/ledger';
import type { Candle, Timeframe } from '@/types/market';
import type { ClosedTrade, OpenPosition, RiskLimits } from '@/types/trading';
import { TIMEFRAMES } from '@/types/market';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(predicate: () => boolean, timeoutMs = 15_000, interval = 60): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(interval);
  }
  return false;
}

interface Harness {
  socket: DerivSocket;
  manager: StrategyManager;
  positions: OpenPosition[];
  closed: ClosedTrade[];
  logs: string[];
  candles: Record<Timeframe, Candle[]>;
  stop: () => void;
}

async function build(overrides: Partial<RiskLimits> = {}): Promise<Harness> {
  const positions: OpenPosition[] = [];
  const closed: ClosedTrade[] = [];
  const logs: string[] = [];
  const candles: Record<Timeframe, Candle[]> = { 60: [], 300: [], 900: [] };
  const risk: RiskLimits = {
    maxStakePerTrade: 5,
    maxOpenPositions: 3,
    maxDailyLoss: 100,
    tradingHalted: false,
    allowRealTrading: false,
    ...overrides,
  };

  const shim = new BrowserSimulatorSocket(12345); // fixed seed → reproducible
  const socket = new DerivSocket({
    url: 'browser-sim',
    mode: 'browser-sim',
    socketFactory: () => shim,
  });

  const manager = new StrategyManager({
    socket,
    log: (level, message) => logs.push(`[${level}] ${message}`),
    getRisk: () => risk,
    getCurrency: () => 'USD',
    getAccountType: () => (socket.session?.isVirtual === false ? 'real' : 'demo'),
    getPositions: () => positions,
    getClosedTrades: () => closed,
    onPositionOpened: (p) => positions.splice(0, positions.length, ...upsertPosition(positions, p)),
    onPositionUpdated: (id, patch) => {
      const i = positions.findIndex((p) => p.contractId === id);
      if (i >= 0) positions[i] = { ...positions[i], ...patch };
    },
    onPositionClosed: (t) => {
      closed.splice(0, closed.length, ...upsertClosedTrade(closed, t));
      const i = positions.findIndex((p) => p.contractId === t.contractId);
      if (i >= 0) positions.splice(i, 1);
    },
  });

  const strategy = new SpikeHunterStrategy({ symbol: 'BOOM1000', zoneBufferPips: 400 }, manager.createContext());
  manager.register(strategy);
  manager.start();

  socket.events.on('candles', ({ granularity, candles: series }) => {
    candles[granularity] = series;
  });
  socket.events.on('position', (incoming) => {
    positions.splice(0, positions.length, ...upsertPosition(positions, incoming));
  });
  socket.events.on('closed', (incoming) => {
    closed.splice(0, closed.length, ...upsertClosedTrade(closed, incoming));
    const i = positions.findIndex((p) => p.contractId === incoming.contractId);
    if (i >= 0) positions.splice(i, 1);
  });
  socket.events.on('tick', (tick) => {
    for (const { value } of TIMEFRAMES) {
      const bucket = Math.floor(tick.epoch / value) * value;
      const series = candles[value];
      const last = series[series.length - 1];
      if (last && last.time === bucket) {
        candles[value] = [
          ...series.slice(0, -1),
          { ...last, high: Math.max(last.high, tick.quote), low: Math.min(last.low, tick.quote), close: tick.quote },
        ];
      } else if (!last || bucket > last.time) {
        candles[value] = [...series, { time: bucket, open: tick.quote, high: tick.quote, low: tick.quote, close: tick.quote }];
      }
    }

    // Feed the strategy engine exactly as the store does.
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
  await until(() => socket.connectionStatus === 'connected', 8000);
  await socket.authorize('browser-sim-token');

  return {
    socket,
    manager,
    positions,
    closed,
    logs,
    candles,
    stop: () => {
      manager.stop();
      socket.disconnect();
    },
  };
}

let harness: Harness | null = null;
afterEach(() => {
  harness?.stop();
  harness = null;
});

describe('in-browser simulator transport', () => {
  it('behaves like a WebSocket: opens, authorizes and reports a demo account', async () => {
    harness = await build();
    expect(harness.socket.connectionStatus).toBe('connected');
    expect(harness.socket.session?.loginId).toMatch(/^VRTC/);
    expect(harness.socket.session?.isVirtual).toBe(true);
    expect(harness.socket.session?.balance).toBe(10000);
  });

  it('serves historical candles for all three timeframes', async () => {
    harness = await build();
    for (const { value } of TIMEFRAMES) {
      const series = await harness.socket.loadCandles('BOOM1000', value, 200);
      expect(series.length).toBeGreaterThan(5);
      expect(series.every((c, i) => i === 0 || c.time > series[i - 1].time)).toBe(true);
    }
  });

  it('streams live ticks that aggregate into candles', async () => {
    harness = await build();
    await harness.socket.loadCandles('BOOM1000', 60, 200);
    harness.socket.subscribeTicks('BOOM1000');
    expect(await until(() => harness!.candles[60].length > 0, 8000)).toBe(true);

    const before = harness.socket.lastTick?.quote ?? 0;
    expect(await until(() => (harness!.socket.lastTick?.quote ?? 0) !== before, 8000)).toBe(true);
    expect(harness.candles[60].at(-1)!.close).toBeGreaterThan(0);
  });

  it('routes a real order end to end and books one receipt', async () => {
    harness = await build();
    harness.socket.subscribeTicks('BOOM1000');

    const position = await harness.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'strategy-1',
      reason: 'browser transport entry',
    });
    expect(position).not.toBeNull();
    expect(position!.hardStopPrice).toBeLessThan(position!.entrySpot);
    expect(position!.simulated).toBe(true);

    // Live P/L arrives from the in-page stream.
    expect(await until(() => (harness!.positions[0]?.updatedAt ?? 0) > position!.updatedAt, 8000)).toBe(true);

    const open = harness.positions[0];
    await harness.manager.closePosition(open.contractId, 'browser transport close', open.currentSpot);
    expect(await until(() => harness!.closed.length === 1, 8000)).toBe(true);
    expect(harness.closed[0].contractId).toBe(open.contractId);
    expect(harness.closed[0].closeReason).toContain('browser transport close');
  });

  it('routes a counter-direction order but warns that it fights the spike', async () => {
    // Boom/Crash both accept MULTUP and MULTDOWN. Refusing one side was our
    // restriction, not the exchange's, so it is routed — with a clear warning.
    harness = await build();
    const result = await harness.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'SELL',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'manual',
      reason: 'operator fade',
      manualDirection: true,
    });
    expect(result).not.toBeNull();
    expect(result!.direction).toBe('SELL');
    expect(result!.contractType).toBe('MULTDOWN');
    expect(harness.logs.some((l) => l.includes('against the') && l.includes('spike bias'))).toBe(true);
    expect(harness.logs.some((l) => l.includes('only permits'))).toBe(false);
  });

  it('opens a batch of contracts for one signal', async () => {
    harness = await build({ maxOpenPositions: 10 });
    harness.socket.subscribeTicks('BOOM1000');
    const manager = harness.manager;

    // Simulate one signal firing three contracts, mirroring enterBatch.
    for (let i = 0; i < 3; i += 1) {
      const position = await manager.executeEntry({
        symbol: 'BOOM1000',
        direction: 'BUY',
        stake: 0.5,
        stopLossTicks: 10,
        strategyId: 'strategy-1',
        reason: `batch ${i + 1}/3`,
      });
      expect(position).not.toBeNull();
    }
    expect(harness.positions).toHaveLength(3);
    // Every contract is independent and carries its own stop.
    expect(new Set(harness.positions.map((p) => p.contractId)).size).toBe(3);
    expect(harness.positions.every((p) => p.hardStopPrice! < p.entrySpot)).toBe(true);
  });

  it('drives the strategy to a non-idle state on real structure', async () => {
    harness = await build();
    await harness.socket.loadCandles('BOOM1000', 900, 200);
    harness.socket.subscribeTicks('BOOM1000');
    harness.manager.get<SpikeHunterStrategy>('strategy-1')!.enabled = true;

    expect(await until(() => harness!.manager.get<SpikeHunterStrategy>('strategy-1')!.getStatus().state !== 'IDLE', 10_000)).toBe(true);
    const status = harness.manager.get<SpikeHunterStrategy>('strategy-1')!.getStatus();
    expect(status.allowedDirection).toBe('BUY');
    expect(status.message.length).toBeGreaterThan(0);
  });

  it('is reproducible from a fixed seed', async () => {
    const a = new BrowserSimulatorSocket(999);
    const b = new BrowserSimulatorSocket(999);
    await wait(120);
    const priceA = a.engineFor('BOOM1000')!.current;
    const priceB = b.engineFor('BOOM1000')!.current;
    expect(priceA).toBe(priceB);
    a.close();
    b.close();
  });

  it('queues requests issued before the socket finishes connecting', async () => {
    // Regression: the UI subscribes on first paint, which happens before the
    // WebSocket handshake settles. Requests used to be rejected outright with
    // "socket not connected", so the hosted build opened with error rows and an
    // empty chart. They must now wait for OPEN instead of failing.
    const socket = new DerivSocket({
      url: 'browser-sim',
      mode: 'browser-sim',
      socketFactory: () => new BrowserSimulatorSocket(21),
    });

    socket.connect();
    // Issued while still CONNECTING.
    const [candles, ticks] = await Promise.all([
      socket.loadCandles('BOOM1000', 60, 5),
      socket.request({ ticks_history: 'BOOM1000', count: 5, end: 'latest', style: 'ticks' }),
    ]);
    socket.disconnect();

    expect(candles.length).toBe(5);
    expect(ticks.msg_type).toBe('history');
  });

  it('rejects a stake the risk engine forbids before any order is sent', async () => {
    harness = await build({ maxStakePerTrade: 1 });
    const result = await harness.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'BUY',
      stake: 50,
      stopLossTicks: 10,
      strategyId: 'test',
      reason: 'too big',
    });
    expect(result).toBeNull();
    expect(harness.logs.some((l) => l.includes('exceeds the'))).toBe(true);
    expect(harness.positions).toHaveLength(0);
  });
});

describe('strategy direction and batch sizing', () => {
  it('honours an explicit sell on Boom and blocks spike exits for it', async () => {
    harness = await build();
    const strategy = harness.manager.get<SpikeHunterStrategy>('strategy-1')!;
    strategy.updateConfig({ direction: 'sell' });

    // The configured side wins over the instrument bias…
    expect(strategy.allowedDirection()).toBe('SELL');
    // …and the strategy knows it is no longer on the spike side.
    expect(strategy.usesNaturalBias()).toBe(false);

    strategy.updateConfig({ direction: 'auto' });
    expect(strategy.allowedDirection()).toBe('BUY');
    expect(strategy.usesNaturalBias()).toBe(true);
  });

  it('treats a manually-taken counter-direction position as untouchable by spike rules', async () => {
    harness = await build();
    harness.socket.subscribeTicks('BOOM1000');
    const strategy = harness.manager.get<SpikeHunterStrategy>('strategy-1')!;
    strategy.enabled = true;

    const manual = await harness.manager.executeEntry({
      symbol: 'BOOM1000',
      direction: 'SELL',
      stake: 0.5,
      stopLossTicks: 10,
      strategyId: 'manual',
      reason: 'operator fade',
      manualDirection: true,
    });
    expect(manual).not.toBeNull();

    // The strategy's own management pass must leave it alone.
    await strategy.manageOpenTrades();
    expect(harness.positions).toHaveLength(1);
    expect(harness.positions[0].manualDirection).toBe(true);
  });

  it('opens the configured number of contracts per signal', async () => {
    harness = await build({ maxOpenPositions: 10 });
    harness.socket.subscribeTicks('BOOM1000');
    const strategy = harness.manager.get<SpikeHunterStrategy>('strategy-1')!;
    strategy.updateConfig({ contractsPerSignal: 2, maxConcurrentTrades: 4 });
    strategy.enabled = true;

    // Drive a batch the way a confirmed setup does.
    await (strategy as unknown as { enterBatch: (n: number, r: string) => Promise<void> }).enterBatch(2, 'test signal');
    expect(harness.positions).toHaveLength(2);
    // Both are real contracts with their own stops and the same side.
    expect(harness.positions.every((p) => p.hardStopPrice! < p.entrySpot)).toBe(true);
    expect(new Set(harness.positions.map((p) => p.contractId)).size).toBe(2);
  });
});
