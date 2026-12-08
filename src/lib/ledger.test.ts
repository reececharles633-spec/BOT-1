import { describe, it, expect } from 'vitest';
import { patchPosition, receiptSummary, removePosition, upsertClosedTrade, upsertPosition } from './ledger';
import type { ClosedTrade, OpenPosition } from '@/types/trading';

const position = (id: string, overrides: Partial<OpenPosition> = {}): OpenPosition => ({
  contractId: id,
  longcode: '',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  entrySpot: 100,
  currentSpot: 100,
  profit: 0,
  priceDelta: 0,
  multiplier: 100,
  boughtAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  stopLoss: 99.9,
  takeProfit: null,
  hardStopPrice: 99.9,
  breakevenArmed: false,
  spikeCaptured: false,
  strategyId: 'strategy-1',
  peakFavourable: 0,
  closing: false,
  simulated: true,
  ...overrides,
});

const trade = (id: string, overrides: Partial<ClosedTrade> = {}): ClosedTrade => ({
  contractId: id,
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  payout: 0.6,
  netPnl: 0.1,
  entrySpot: 100,
  exitSpot: 100.5,
  openedAt: 1_700_000_000_000,
  closedAt: 1_700_000_001_000,
  outcome: 'WIN',
  slippagePoints: 0,
  closeReason: 'Deriv settlement',
  strategyId: 'external',
  simulated: true,
  ...overrides,
});

describe('position ledger', () => {
  it('never duplicates a contract id', () => {
    let ledger = upsertPosition([], position('1'));
    ledger = upsertPosition(ledger, position('1', { currentSpot: 101, profit: 0.05 }));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].currentSpot).toBe(101);
    expect(ledger[0].profit).toBe(0.05);
  });

  it('keeps strategy-owned fields when Deriv echoes market data', () => {
    const owned = position('1', { strategyId: 'strategy-1', hardStopPrice: 99.9, stake: 0.5 });
    const echo = position('1', {
      strategyId: '',
      hardStopPrice: null,
      stake: 0,
      entrySpot: 0,
      currentSpot: 102,
      profit: 0.2,
      peakFavourable: 4,
    });
    const merged = upsertPosition([owned], echo)[0];
    expect(merged.strategyId).toBe('strategy-1');
    expect(merged.hardStopPrice).toBe(99.9);
    expect(merged.stake).toBe(0.5);
    expect(merged.entrySpot).toBe(100);
    // Market data is authoritative…
    expect(merged.currentSpot).toBe(102);
    expect(merged.profit).toBe(0.2);
    // …and peak excursion only ever grows.
    expect(merged.peakFavourable).toBe(4);
  });

  it('patches only the target position', () => {
    const ledger = [position('1'), position('2')];
    const next = patchPosition(ledger, '2', { closing: true });
    expect(next[0].closing).toBe(false);
    expect(next[1].closing).toBe(true);
    expect(patchPosition(ledger, 'missing', { closing: true })).toBe(ledger);
  });

  it('removes positions idempotently', () => {
    const ledger = [position('1'), position('2')];
    expect(removePosition(ledger, '1')).toHaveLength(1);
    const once = removePosition(ledger, '1');
    expect(removePosition(once, '1')).toBe(once);
  });
});

describe('receipt ledger', () => {
  it('records a settlement exactly once', () => {
    let ledger = upsertClosedTrade([], trade('1'));
    ledger = upsertClosedTrade(ledger, trade('1'));
    expect(ledger).toHaveLength(1);
  });

  it('prefers our specific close reason over Deriv generic settlement text', () => {
    // The generic settlement arrives *after* our attributed close: the specific
    // reason must survive the merge.
    let ledger = upsertClosedTrade([], trade('1', { closeReason: 'Hard stop: 15.0 pts adverse', strategyId: 'strategy-1' }));
    ledger = upsertClosedTrade(ledger, trade('1', { closeReason: 'Deriv settlement' }));
    expect(ledger[0].closeReason).toBe('Hard stop: 15.0 pts adverse');
    expect(ledger[0].strategyId).toBe('strategy-1');
  });

  it('upgrades a generic reason when the detailed one arrives late', () => {
    let ledger = upsertClosedTrade([], trade('1', { closeReason: 'Deriv settlement' }));
    ledger = upsertClosedTrade(ledger, trade('1', { closeReason: 'Spike captured: +22.0 pts', netPnl: 0.42 }));
    expect(ledger[0].closeReason).toBe('Spike captured: +22.0 pts');
    expect(ledger[0].netPnl).toBe(0.42);
  });

  it('settlement figures always win over local estimates', () => {
    let ledger = upsertClosedTrade([], trade('1', { payout: 0, netPnl: -0.5, outcome: 'LOSS' }));
    ledger = upsertClosedTrade(ledger, trade('1', { payout: 0.53, netPnl: 0.03, outcome: 'WIN', exitSpot: 100.2 }));
    expect(ledger[0].payout).toBe(0.53);
    expect(ledger[0].outcome).toBe('WIN');
    expect(ledger[0].exitSpot).toBe(100.2);
  });

  it('returns the same reference when nothing changed', () => {
    const ledger = upsertClosedTrade([], trade('1'));
    expect(upsertClosedTrade(ledger, trade('1'))).toBe(ledger);
  });
});

describe('receipt summary', () => {
  it('computes win rate from decided trades only', () => {
    const trades = [
      trade('1', { outcome: 'WIN', netPnl: 0.4 }),
      trade('2', { outcome: 'LOSS', netPnl: -0.5 }),
      trade('3', { outcome: 'WIN', netPnl: 0.2 }),
      trade('4', { outcome: 'BREAKEVEN', netPnl: 0 }),
    ];
    const s = receiptSummary(trades);
    expect(s.count).toBe(4);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.winRate).toBeCloseTo(66.666, 2);
    expect(s.net).toBeCloseTo(0.1, 5);
  });

  it('handles an empty ledger without dividing by zero', () => {
    const s = receiptSummary([]);
    expect(s.winRate).toBe(0);
    expect(s.avgSlippage).toBe(0);
  });
});
