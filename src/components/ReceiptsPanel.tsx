import { useMemo } from 'react';
import { Receipt, ArrowUpRight, ArrowDownRight, Download } from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import { INSTRUMENTS } from '@/types/market';
import { money, price as fmtPrice, signedMoney, timeOnly, dateTime, pnlClass, outcomeClass } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';

export function ReceiptsPanel() {
  const trades = useWorkstation((s) => s.closedTrades);
  const currency = useWorkstation((s) => s.currency);

  const summary = useMemo(() => {
    const net = trades.reduce((acc, t) => acc + t.netPnl, 0);
    const wins = trades.filter((t) => t.outcome === 'WIN').length;
    const losses = trades.filter((t) => t.outcome === 'LOSS').length;
    const decided = wins + losses;
    const staked = trades.reduce((acc, t) => acc + t.stake, 0);
    return {
      count: trades.length,
      net,
      wins,
      losses,
      winRate: decided ? (wins / decided) * 100 : 0,
      staked,
      avgSlippage: trades.length ? trades.reduce((a, t) => a + Math.abs(t.slippagePoints), 0) / trades.length : 0,
    };
  }, [trades]);

  const exportCsv = () => {
    const header = ['opened', 'closed', 'contract_id', 'symbol', 'side', 'stake', 'payout', 'net_pnl', 'outcome', 'slippage_pts', 'reason'];
    const rows = trades.map((t) => [
      new Date(t.openedAt).toISOString(),
      new Date(t.closedAt).toISOString(),
      t.contractId,
      t.symbol,
      t.direction,
      t.stake.toFixed(2),
      t.payout.toFixed(2),
      t.netPnl.toFixed(2),
      t.outcome,
      t.slippagePoints.toFixed(2),
      `"${t.closeReason.replace(/"/g, '""')}"`,
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `receipts-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="panel lg:min-h-0">
      <header className="panel-header">
        <div className="flex items-center gap-2">
          <span className="panel-title">
            <Receipt className="h-3.5 w-3.5" />
            Receipts &amp; history
          </span>
          <span className="numeric rounded bg-terminal-750 px-1.5 py-0.5 text-[10px] text-slate-400">{trades.length}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className={cn('numeric text-xs font-semibold', pnlClass(summary.net))}>{signedMoney(summary.net, currency)}</span>
          <Button variant="ghost" size="iconSm" onClick={exportCsv} disabled={!trades.length} title="Export CSV">
            <Download className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      <div className="min-h-0 overflow-x-auto lg:flex-1 lg:overflow-y-auto">
        {trades.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-6 py-8 text-center">
            <Receipt className="h-6 w-6 text-slate-700" />
            <p className="text-xs font-medium text-slate-500">No settled trades yet</p>
            <p className="max-w-[280px] text-[10px] leading-relaxed text-slate-600">
              Every closed contract lands here with its realised P/L, slippage and the exact reason it was closed.
            </p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 bg-terminal-900">
              <tr className="border-b border-terminal-700/70 text-[10px] uppercase tracking-wider text-slate-500">
                <th className="whitespace-nowrap py-1.5 pl-3 font-medium">Time</th>
                <th className="whitespace-nowrap py-1.5 font-medium">Contract</th>
                <th className="whitespace-nowrap py-1.5 font-medium">Symbol</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">Stake</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">Payout</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">Net P/L</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">Slip</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">Status</th>
                <th className="whitespace-nowrap py-1.5 pr-3 font-medium">Reason</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((trade) => {
                const instrument = INSTRUMENTS[trade.symbol];
                return (
                  <tr key={trade.contractId} className="border-b border-terminal-800/70 text-[11px] hover:bg-terminal-850/60">
                    <td className="numeric whitespace-nowrap py-1.5 pl-3 text-[10px] text-slate-500" title={dateTime(trade.closedAt)}>
                      {timeOnly(trade.closedAt)}
                    </td>
                    <td className="numeric py-1.5 text-slate-400">{trade.contractId}</td>
                    <td className="whitespace-nowrap py-1.5 text-slate-300">
                      <span className="flex items-center gap-1">
                        {trade.direction === 'BUY' ? (
                          <ArrowUpRight className="h-3 w-3 text-bull" />
                        ) : (
                          <ArrowDownRight className="h-3 w-3 text-bear" />
                        )}
                        {instrument?.shortLabel ?? trade.symbol}
                      </span>
                    </td>
                    <td className="numeric py-1.5 text-right text-slate-400">{money(trade.stake, currency)}</td>
                    <td className="numeric py-1.5 text-right text-slate-300">{money(trade.payout, currency)}</td>
                    <td className={cn('numeric py-1.5 text-right font-semibold', pnlClass(trade.netPnl))}>
                      {signedMoney(trade.netPnl, currency)}
                    </td>
                    <td
                      className={cn('numeric py-1.5 text-right text-[10px]', Math.abs(trade.slippagePoints) > 2 ? 'text-amberish' : 'text-slate-500')}
                      title="Fill vs. requested exit price, in points"
                    >
                      {trade.slippagePoints.toFixed(1)}
                    </td>
                    <td className="py-1.5 text-right">
                      <span className={cn('inline-block rounded border px-1.5 py-0.5 text-[9px] font-bold', outcomeClass(trade.outcome))}>
                        {trade.outcome}
                      </span>
                    </td>
                    <td className="max-w-[220px] truncate py-1.5 pr-3 text-[10px] text-slate-500" title={trade.closeReason}>
                      {trade.closeReason}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <footer className="grid shrink-0 grid-cols-4 gap-2 border-t border-terminal-700/70 px-3 py-2">
        <Stat label="Trades" value={String(summary.count)} />
        <Stat label="Win rate" value={`${summary.winRate.toFixed(1)}%`} accent={summary.winRate >= 50 ? 'bull' : 'default'} />
        <Stat label="Net realised" value={signedMoney(summary.net, currency)} accent={summary.net >= 0 ? 'bull' : 'bear'} />
        <Stat label="Avg slip" value={`${summary.avgSlippage.toFixed(1)} pts`} />
      </footer>
    </section>
  );
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: 'bull' | 'bear' | 'default' }) {
  return (
    <div className="leading-tight">
      <div className="text-[9px] uppercase tracking-wide text-slate-600">{label}</div>
      <div
        className={cn(
          'numeric text-[11px] font-semibold',
          accent === 'bull' ? 'text-bull' : accent === 'bear' ? 'text-bear' : 'text-slate-200',
        )}
      >
        {value}
      </div>
    </div>
  );
}

export { fmtPrice };
