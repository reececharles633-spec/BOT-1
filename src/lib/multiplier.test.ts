/**
 * multiplier.test.ts — pins the exchange's multiplier economics.
 *
 * The whole backtest is only as trustworthy as this formula, and the live
 * simulator now delegates to it, so these cases double as a regression test for
 * the demo account's P/L.
 */
import { describe, it, expect } from 'vitest';
import { COMMISSION_RATE, exitSpotForPnl, multiplierPnl, netPnl, roundTripCommission } from './multiplier';

describe('multiplierPnl', () => {
  it('matches the documented formula: stake x multiplier x %move - commission', () => {
    // 0.5 stake, x100, +0.02% move (10,000 -> 10,002).
    const result = multiplierPnl({
      direction: 'BUY',
      stake: 0.5,
      entrySpot: 10_000,
      exitSpot: 10_002,
      multiplier: 100,
    });
    // gross = 0.5 * 100 * 0.0002 * 100 = 1.00
    expect(result.gross).toBe(1);
    // commission = 0.5 * 0.005 * 2 = 0.005 -> 0.01 at 2dp
    expect(result.commission).toBe(0.01);
    expect(result.net).toBe(0.99);
  });

  it('inverts the sign for a SELL contract', () => {
    // A small move, so neither leg hits the loss cap.
    const buy = multiplierPnl({ direction: 'BUY', stake: 1, entrySpot: 1000, exitSpot: 1000.1, multiplier: 10 });
    const sell = multiplierPnl({ direction: 'SELL', stake: 1, entrySpot: 1000, exitSpot: 1000.1, multiplier: 10 });
    expect(buy.net).toBeGreaterThan(0);
    expect(sell.net).toBeLessThan(0);
    // Symmetric, because commission is a fixed cost added to both legs of
    // either direction rather than a percentage of the result.
    expect(buy.net).toBeCloseTo(0.09, 2);
    expect(sell.net).toBeCloseTo(-0.11, 2);
  });

  it('caps a big adverse move at the stake, not a multiple of it', () => {
    // -1% on a x100 contract is -100% of stake: gross floors at -stake while
    // the un-capped figure would be -1 * 100 * 0.01 * 100 = -100.
    const sell = multiplierPnl({ direction: 'SELL', stake: 1, entrySpot: 1000, exitSpot: 1010, multiplier: 100 });
    expect(sell.gross).toBe(-1);
    expect(sell.net).toBe(-1.01);
  });

  it('never loses more than the stake', () => {
    // A 50% crash on a x1000 contract would be -500x the stake, capped to -stake.
    const result = multiplierPnl({ direction: 'BUY', stake: 2, entrySpot: 1000, exitSpot: 500, multiplier: 1000 });
    // Gross is floored at -stake; commission is charged on top.
    expect(result.gross).toBe(-2);
    expect(result.net).toBe(-2.02);
  });

  it('charges commission on both sides of the round trip', () => {
    expect(roundTripCommission(100)).toBeCloseTo(1, 4);
    expect(COMMISSION_RATE * 2 * 100).toBeCloseTo(1, 6);
  });

  it('is exactly break-even at the entry price, less commission', () => {
    const result = multiplierPnl({ direction: 'BUY', stake: 1, entrySpot: 5000, exitSpot: 5000, multiplier: 400 });
    expect(result.gross).toBe(0);
    expect(result.net).toBe(-result.commission);
  });

  it('returns zeros rather than NaN for degenerate inputs', () => {
    expect(netPnl({ direction: 'BUY', stake: 0, entrySpot: 0, exitSpot: 10, multiplier: 100 })).toBe(0);
  });

  it('round-trips through exitSpotForPnl', () => {
    const spot = exitSpotForPnl('BUY', 1000, 1.5, 0.5, 600);
    const back = multiplierPnl({ direction: 'BUY', stake: 0.5, entrySpot: 1000, exitSpot: spot, multiplier: 600 });
    expect(back.gross).toBeCloseTo(1.5, 1);
  });
});
