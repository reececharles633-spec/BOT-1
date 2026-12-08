import { useMemo, useState } from 'react';
import { ArrowUpRight, ArrowDownRight, Download, CircleSlash } from 'lucide-react';
import type { BacktestResult, BacktestTrade } from '@/types/backtest';
import { money, price as fmtPrice, signedMoney, timeOnly, pnlClass } from '@/lib/format';
import { INSTRUMENTS } from '@/types/market';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';

type SortKey = 'closedAt' | 'netPnl' | 'duration';

export interface BacktestTradesTableProps {
  result: BacktestResult;
  selected: BacktestTrade | null;
  onSelect: (trade: BacktestTrade | null) => void;
}

const EXIT_LABELS: Record<BacktestTrade['exitReason'], string> = {
  spike: 'Spike',
  'hard-stop': 'Hard stop',
  breakeven: 'Breakeven',
  'take-profit': 'Take profit',
  trail: 'Trail',
  'end-of-data': 'End of data',
  manual: 'Manual',
};

export function BacktestTradesTable({ result, selected, onSelect }: BacktestTradesTableProps) {
  const [sortKey, setSortKey] = useState<SortKey>('closedAt');
  const [onlyLosses, setOnlyLosses] = useState(false);
  const instrument = INSTRUMENTS[result.options.symbol];
  const currency = 'USD';

  const rows = useMemo(() => {
    const list = onlyLosses ? result.trades.filter((t) => t.netPnl < 0) : [...result.trades];
    return list.sort((a, b) => {
      if (sortKey === 'netPnl') return b.netPnl - a.netPnl;
      if (sortKey === 'duration') return b.closedAt - b.openedAt - (a.closedAt - a.openedAt);
      return b.closedAt - a.closedAt;
    });
  }, [result.trades, sortKey, onlyLosses]);

  const exportCsv = () => {
    const header = [
      'contract_id',
      'opened_utc',
      'closed_utc',
      'symbol',
      'direction',
      'stake',
      'entry_spot',
      'exit_spot',
      'points',
      'gross_pnl',
      'commission',
      'net_pnl',
      'equity_after',
      'outcome',
      'exit_reason',
      'hold_seconds',
      'max_adverse_points',
      'max_favourable_points',
    ].join(',');
    const body = result.trades
      .map((t) =>
        [
          t.contractId,
          new Date(t.openedAt).toISOString(),
          new Date(t.closedAt).toISOString(),
          t.symbol,
          t.direction,
          t.stake.toFixed(2),
          t.entrySpot.toFixed(2),
          t.exitSpot.toFixed(2),
          (t.direction === 'BUY' ? (t.exitSpot - t.entrySpot) / 0.01 : (t.entrySpot - t.exitSpot) / 0.01).toFixed(1),
          t.grossPnl.toFixed(2),
          t.commission.toFixed(2),
          t.netPnl.toFixed(2),
          t.equityAfter.toFixed(2),
          t.outcome,
          t.exitReason,
          ((t.closedAt - t.openedAt) / 1000).toFixed(0),
          t.maxAdversePoints.toFixed(1),
          t.maxFavourablePoints.toFixed(1),
        ].join(','),
      )
      .join('\n');

    const blob = new Blob([`${header}\n${body}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `backtest-${result.options.symbol}-${result.data.from}-${result.data.to}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (!result.trades.length) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
        <CircleSlash className="h-6 w-6 text-slate-700" />
        <p className="text-xs font-medium text-slate-400">No trades in this window</p>
        {result.notes.map((note) => (
          <p key={note} className="max-w-lg text-[10px] leading-relaxed text-slate-500">
            {note}
          </p>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-terminal-700/70 px-2 py-1.5">
        <div className="flex items-center gap-1">
          <SortButton active={sortKey === 'closedAt'} onClick={() => setSortKey('closedAt')}>
            Newest
          </SortButton>
          <SortButton active={sortKey === 'netPnl'} onClick={() => setSortKey('netPnl')}>
            Best P/L
          </SortButton>
          <SortButton active={sortKey === 'duration'} onClick={() => setSortKey('duration')}>
            Longest
          </SortButton>
          <span className="mx-1 h-4 w-px bg-terminal-700" />
          <SortButton active={onlyLosses} onClick={() => setOnlyLosses((v) => !v)}>
            Losses only
          </SortButton>
        </div>
        <div className="flex items-center gap-2">
          <span className="numeric text-[10px] text-slate-500">{rows.length} rows</span>
          <Button variant="ghost" size="iconSm" onClick={exportCsv} title="Export trades as CSV">
            <Download className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-terminal-900">
            <tr className="border-b border-terminal-700/70 text-[9px] uppercase tracking-wider text-slate-500">
              <th className="py-1.5 pl-2 font-medium">Closed</th>
              <th className="py-1.5 font-medium">Side</th>
              <th className="py-1.5 text-right font-medium">Stake</th>
              <th className="py-1.5 text-right font-medium">Entry</th>
              <th className="py-1.5 text-right font-medium">Exit</th>
              <th className="py-1.5 text-right font-medium">Pts</th>
              <th className="py-1.5 text-right font-medium">Gross</th>
              <th className="py-1.5 text-right font-medium">Comm.</th>
              <th className="py-1.5 text-right font-medium">Net P/L</th>
              <th className="py-1.5 text-right font-medium">Equity</th>
              <th className="py-1.5 text-right font-medium">Hold</th>
              <th className="py-1.5 pr-2 text-right font-medium">Exit</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const isBuy = t.direction === 'BUY';
              const points = isBuy ? (t.exitSpot - t.entrySpot) / 0.01 : (t.entrySpot - t.exitSpot) / 0.01;
              const hold = Math.round((t.closedAt - t.openedAt) / 1000);
              const isSelected = selected?.contractId === t.contractId;
              return (
                <tr
                  key={`${t.contractId}-${t.closedAt}`}
                  onClick={() => onSelect(isSelected ? null : t)}
                  className={cn(
                    'cursor-pointer border-b border-terminal-800/70 text-[11px] transition-colors hover:bg-terminal-850/60',
                    isSelected && 'bg-accent/10',
                  )}
                >
                  <td className="numeric py-1 pl-2 text-slate-400">{timeOnly(t.closedAt)}</td>
                  <td className="py-1">
                    <span
                      className={cn(
                        'inline-flex items-center gap-0.5 rounded px-1 text-[9px] font-bold',
                        isBuy ? 'bg-bull/15 text-bull' : 'bg-bear/15 text-bear',
                      )}
                    >
                      {isBuy ? <ArrowUpRight className="h-2.5 w-2.5" /> : <ArrowDownRight className="h-2.5 w-2.5" />}
                      {t.direction}
                    </span>
                  </td>
                  <td className="numeric py-1 text-right text-slate-400">{t.stake.toFixed(2)}</td>
                  <td className="numeric py-1 text-right text-slate-300">{fmtPrice(t.entrySpot, instrument.pipSize)}</td>
                  <td className="numeric py-1 text-right text-slate-300">{fmtPrice(t.exitSpot, instrument.pipSize)}</td>
                  <td className={cn('numeric py-1 text-right', pnlClass(points))}>{points.toFixed(1)}</td>
                  <td className={cn('numeric py-1 text-right', pnlClass(t.grossPnl))}>{signedMoney(t.grossPnl, currency)}</td>
                  <td className="numeric py-1 text-right text-slate-500">−{t.commission.toFixed(2)}</td>
                  <td className={cn('numeric py-1 text-right font-semibold', pnlClass(t.netPnl))}>
                    {signedMoney(t.netPnl, currency)}
                  </td>
                  <td className="numeric py-1 text-right text-slate-400">{money(t.equityAfter, currency)}</td>
                  <td className="numeric py-1 text-right text-slate-500">
                    {hold >= 60 ? `${Math.floor(hold / 60)}m` : `${hold}s`}
                  </td>
                  <td className="py-1 pr-2 text-right text-[10px] text-slate-500">{EXIT_LABELS[t.exitReason]}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SortButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'h-6 rounded px-1.5 text-[10px] font-semibold transition-colors',
        active ? 'bg-accent/20 text-accent' : 'text-slate-500 hover:bg-terminal-750 hover:text-slate-300',
      )}
    >
      {children}
    </button>
  );
}
