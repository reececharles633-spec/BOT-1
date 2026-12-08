/**
 * ledger.ts — pure, idempotent reducers for positions and receipts.
 * ---------------------------------------------------------------------------
 * Why this exists: a single close travels through two independent paths —
 * (a) the answer to our `sell` request, enriched by the StrategyManager, and
 * (b) the settled `proposal_open_contract` stream from Deriv. Both carry the
 * same contract id, and their arrival order is not guaranteed. The ledger
 * therefore has to be an idempotent *merge*, not an append.
 *
 * Keeping these pure makes them trivially testable and lets the store and the
 * integration tests share exactly one implementation.
 */
import type { ClosedTrade, OpenPosition } from '@/types/trading';

/** Merge a live contract update into the position ledger. Never duplicates. */
export function upsertPosition(ledger: OpenPosition[], incoming: OpenPosition): OpenPosition[] {
  const index = ledger.findIndex((p) => p.contractId === incoming.contractId);
  if (index < 0) {
    return [...ledger, { ...incoming, strategyId: incoming.strategyId || 'external' }];
  }
  const existing = ledger[index];
  const merged: OpenPosition = {
    ...existing,
    // Market data always comes from the exchange…
    currentSpot: incoming.currentSpot,
    profit: incoming.profit,
    priceDelta: incoming.priceDelta,
    updatedAt: incoming.updatedAt,
    longcode: incoming.longcode || existing.longcode,
    // …while strategy/order data is authoritative on our side.
    entrySpot: existing.entrySpot || incoming.entrySpot,
    stake: existing.stake || incoming.stake,
    hardStopPrice: existing.hardStopPrice ?? incoming.hardStopPrice,
    peakFavourable: Math.max(existing.peakFavourable, incoming.peakFavourable),
    // The multiplier and the manual-direction flag are decided at entry, so a
    // later exchange update must never overwrite them.
    multiplier: existing.multiplier || incoming.multiplier,
    manualDirection: existing.manualDirection ?? incoming.manualDirection,
  };
  const next = [...ledger];
  next[index] = merged;
  return next;
}

/** Patch a single position by id. Unknown ids are ignored. */
export function patchPosition(
  ledger: OpenPosition[],
  contractId: string,
  patch: Partial<OpenPosition>,
): OpenPosition[] {
  const index = ledger.findIndex((p) => p.contractId === contractId);
  if (index < 0) return ledger;
  const next = [...ledger];
  next[index] = { ...next[index], ...patch };
  return next;
}

/**
 * True when `reason` is Deriv's generic settlement text rather than a reason we
 * generated (hard stop, spike capture, kill switch, …). Our own reasons are
 * strictly more informative, so they win when both paths report a close.
 */
function isGenericReason(reason: string | undefined | null): boolean {
  if (!reason) return true;
  return /deriv settlement|^$/i.test(reason.trim());
}

/**
 * Merge a settled contract into the receipt ledger.
 * The first write seeds the record; later writes only fill in gaps or replace a
 * generic reason with a specific one. Returns the same array when nothing
 * changed, so React can skip re-rendering.
 */
export function upsertClosedTrade(ledger: ClosedTrade[], incoming: ClosedTrade): ClosedTrade[] {
  const index = ledger.findIndex((t) => t.contractId === incoming.contractId);
  if (index < 0) return [incoming, ...ledger];

  const existing = ledger[index];
  const preferIncomingReason = isGenericReason(existing.closeReason) && !isGenericReason(incoming.closeReason);
  const merged: ClosedTrade = {
    ...existing,
    // Settlement figures from Deriv are authoritative.
    payout: incoming.payout || existing.payout,
    netPnl: incoming.netPnl,
    exitSpot: incoming.exitSpot || existing.exitSpot,
    outcome: incoming.outcome,
    closedAt: incoming.closedAt || existing.closedAt,
    closeReason: preferIncomingReason ? incoming.closeReason : existing.closeReason,
    strategyId: existing.strategyId !== 'external' ? existing.strategyId : incoming.strategyId,
    slippagePoints: preferIncomingReason ? incoming.slippagePoints : existing.slippagePoints,
  };

  const unchanged =
    merged.payout === existing.payout &&
    merged.netPnl === existing.netPnl &&
    merged.exitSpot === existing.exitSpot &&
    merged.outcome === existing.outcome &&
    merged.closeReason === existing.closeReason &&
    merged.strategyId === existing.strategyId &&
    merged.slippagePoints === existing.slippagePoints;
  if (unchanged) return ledger;

  const next = [...ledger];
  next[index] = merged;
  return next;
}

/** Remove a position once its receipt is booked. */
export function removePosition(ledger: OpenPosition[], contractId: string): OpenPosition[] {
  return ledger.some((p) => p.contractId === contractId)
    ? ledger.filter((p) => p.contractId !== contractId)
    : ledger;
}

/** Session statistics for the receipts footer. */
export function receiptSummary(trades: ClosedTrade[]): {
  count: number;
  net: number;
  wins: number;
  losses: number;
  winRate: number;
  staked: number;
  avgSlippage: number;
} {
  const net = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const wins = trades.filter((t) => t.outcome === 'WIN').length;
  const losses = trades.filter((t) => t.outcome === 'LOSS').length;
  const decided = wins + losses;
  return {
    count: trades.length,
    net,
    wins,
    losses,
    winRate: decided ? (wins / decided) * 100 : 0,
    staked: trades.reduce((acc, t) => acc + t.stake, 0),
    avgSlippage: trades.length ? trades.reduce((a, t) => a + Math.abs(t.slippagePoints), 0) / trades.length : 0,
  };
}
