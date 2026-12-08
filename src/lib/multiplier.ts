/**
 * multiplier.ts — the single definition of multiplier-contract economics.
 * ---------------------------------------------------------------------------
 * Deriv's multiplier contracts settle like this:
 *
 *   P/L = stake × multiplier × (percentage price change) − commission
 *       = stake × multiplier × ((exit − entry) / entry) × 100 − commission
 *
 * for an "Up" contract; a "Down" contract negates the percentage change. Losses
 * are capped at the stake, plus commission.
 *
 * Every part of this system that needs a P/L number calls this module:
 *
 *   • the in-browser simulator (so the hosted demo matches the maths)
 *   • the backtest engine (so a replay books exactly what live would have)
 *   • the terminal's own recomputation when reconciling a rate-limited stream
 *
 * Keeping it in one place is the point: if the simulator drifted from the
 * backtest, a backtest result would stop being a prediction of live behaviour.
 */
import { roundTo } from './indicators.ts';

/**
 * Commission, as a fraction of stake per side of the trade.
 *
 * Deriv's published multiplier commission is roughly 0.5%–2% per side depending
 * on instrument and holding period; these synthetic indices sit at the low end.
 * Charged on entry and again on exit, so a round trip pays twice this.
 */
export const COMMISSION_RATE = 0.005;

/** Stake-relative commission for a round trip (entry + exit). */
export function roundTripCommission(stake: number): number {
  return roundTo(stake * COMMISSION_RATE * 2, 4);
}

export interface PnlArgs {
  direction: 'BUY' | 'SELL';
  stake: number;
  entrySpot: number;
  exitSpot: number;
  multiplier: number;
  /** Charge entry+exit commission. Defaults to true. */
  commission?: boolean;
}

export interface PnlBreakdown {
  /** Signed percentage move in the trade's favour, e.g. 0.0042 for +0.42%. */
  pctMove: number;
  /** P/L from price movement alone, before any commission. */
  gross: number;
  /** Commission actually charged (positive number). */
  commission: number;
  /** gross − commission, floored at −stake by the multiplier loss cap. */
  net: number;
}

/**
 * Value a multiplier position.
 *
 * The loss floor is `-stake - commission`: your capital at risk is the stake,
 * and commission is charged on top of it. The gross figure is floored first so
 * a huge adverse move cannot produce a loss larger than the stake.
 */
export function multiplierPnl({
  direction,
  stake,
  entrySpot,
  exitSpot,
  multiplier,
  commission = true,
}: PnlArgs): PnlBreakdown {
  if (!entrySpot || !stake || !multiplier) {
    return { pctMove: 0, gross: 0, commission: 0, net: 0 };
  }
  const rawPct = (exitSpot - entrySpot) / entrySpot;
  const pctMove = direction === 'BUY' ? rawPct : -rawPct;
  const gross = roundTo(Math.max(stake * multiplier * pctMove * 100, -stake), 2);
  const fee = commission ? roundTo(stake * COMMISSION_RATE * 2, 2) : 0;
  const net = roundTo(Math.max(gross - fee, -stake - fee), 2);
  return { pctMove, gross, commission: fee, net };
}

/** Convenience: just the net number. */
export function netPnl(args: PnlArgs): number {
  return multiplierPnl(args).net;
}

/**
 * The exit spot implied by a target P/L.
 *
 * Used to convert the strategy's tick-based stop/target into an actual price,
 * for chart lines and for the simulator's resting-stop checks.
 */
export function exitSpotForPnl(
  direction: 'BUY' | 'SELL',
  entrySpot: number,
  targetPnl: number,
  stake: number,
  multiplier: number,
): number {
  if (!stake || !multiplier) return entrySpot;
  const pct = targetPnl / (stake * multiplier * 100);
  const signed = direction === 'BUY' ? pct : -pct;
  return roundTo(entrySpot * (1 + signed), 4);
}

/**
 * Price distance that corresponds to one point of P/L at the given stake.
 * Useful for explaining why a 15-point stop costs what it does.
 */
export function pointsForPnl(
  points: number,
  entrySpot: number,
  stake: number,
  multiplier: number,
): number {
  return roundTo((stake * multiplier * (points * 0.01 / entrySpot) * 100), 2);
}
