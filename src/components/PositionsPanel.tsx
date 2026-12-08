import { useMemo } from 'react';
import { X, Layers, TrendingUp, TrendingDown } from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import { INSTRUMENTS } from '@/types/market';
import { money, price as fmtPrice, signedMoney, signedNumber, pnlClass, timeOnly } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';

export function PositionsPanel() {
  const positions = useWorkstation((s) => s.positions);
  const closePosition = useWorkstation((s) => s.closePosition);
  const currency = useWorkstation((s) => s.currency);
  // ZERO-TICK UPDATE NOTE: the strategy mutates open positions on every tick,
  // so this table re-renders at tick rate by design. Rows are keyed by contract
  // id and the numbers are text-only, which keeps each paint to a few nodes.

  const totals = useMemo(() => {
    const unrealised = positions.reduce((acc, p) => acc + p.profit, 0);
    const staked = positions.reduce((acc, p) => acc + p.stake, 0);
    return { unrealised, staked, pct: staked > 0 ? (unrealised / staked) * 100 : 0 };
  }, [positions]);

  return (
    <section className="panel lg:min-h-0">
      <header className="panel-header">
        <div className="flex items-center gap-2">
          <span className="panel-title">
            <Layers className="h-3.5 w-3.5" />
            Open positions
          </span>
          <span className="numeric rounded bg-terminal-750 px-1.5 py-0.5 text-[10px] text-slate-400">{positions.length}</span>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[10px] uppercase tracking-wide text-slate-500">Unrealised</span>
            <span className={cn('numeric text-sm font-semibold', pnlClass(totals.unrealised))}>
              {signedMoney(totals.unrealised, currency)}
            </span>
            {positions.length ? (
              <span className={cn('numeric text-[10px]', pnlClass(totals.unrealised))}>
                ({signedNumber(totals.pct, 2)}%)
              </span>
            ) : null}
          </div>
        </div>
      </header>

      <div className="min-h-0 overflow-x-auto lg:flex-1 lg:overflow-y-auto">
        {positions.length === 0 ? (
          <EmptyState />
        ) : (
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 bg-terminal-900">
              <tr className="border-b border-terminal-700/70 text-[10px] uppercase tracking-wider text-slate-500">
                <Th className="pl-3">Contract</Th>
                <Th>Asset</Th>
                <Th>Side</Th>
                <Th align="right">Stake</Th>
                <Th align="right">Entry</Th>
                <Th align="right">Current</Th>
                <Th align="right">P/L</Th>
                <Th align="right">P/L %</Th>
                <Th align="right">Opened</Th>
                <Th className="pr-3 text-right">Action</Th>
              </tr>
            </thead>
            <tbody>
              {positions.map((position) => {
                const instrument = INSTRUMENTS[position.symbol];
                const pct = position.stake > 0 ? (position.profit / position.stake) * 100 : 0;
                const isBuy = position.direction === 'BUY';
                return (
                  <tr
                    key={position.contractId}
                    className={cn(
                      'group border-b border-terminal-800/70 text-[11px] transition-colors hover:bg-terminal-850/60',
                      position.closing && 'opacity-50',
                    )}
                  >
                    <td className="numeric py-1.5 pl-3 text-slate-400">
                      {position.contractId}
                      {position.simulated ? (
                        <span className="ml-1 rounded bg-amberish/15 px-1 text-[9px] font-semibold text-amberish">SIM</span>
                      ) : null}
                    </td>
                    <td className="py-1.5 font-medium text-slate-200">{instrument?.shortLabel ?? position.symbol}</td>
                    <td className="py-1.5">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold',
                          isBuy ? 'bg-bull/15 text-bull' : 'bg-bear/15 text-bear',
                        )}
                      >
                        {isBuy ? <TrendingUp className="h-2.5 w-2.5" /> : <TrendingDown className="h-2.5 w-2.5" />}
                        {position.direction}
                      </span>
                    </td>
                    <td className="numeric py-1.5 text-right text-slate-300">{money(position.stake, currency)}</td>
                    <td className="numeric py-1.5 text-right text-slate-300">{fmtPrice(position.entrySpot, instrument?.pipSize)}</td>
                    <td className="numeric py-1.5 text-right text-slate-200">{fmtPrice(position.currentSpot, instrument?.pipSize)}</td>
                    <td className={cn('numeric py-1.5 text-right font-semibold', pnlClass(position.profit))}>
                      {signedMoney(position.profit, currency)}
                    </td>
                    <td className={cn('numeric py-1.5 text-right', pnlClass(pct))}>{signedNumber(pct, 2)}%</td>
                    <td className="numeric py-1.5 text-right text-[10px] text-slate-500">{timeOnly(position.boughtAt)}</td>
                    <td className="py-1.5 pr-3 text-right">
                      <Button
                        variant="bear"
                        size="xs"
                        onClick={() => void closePosition(position.contractId)}
                        disabled={position.closing}
                        title={`Close contract #${position.contractId}`}
                      >
                        <X className="h-3 w-3" />
                        {position.closing ? 'Closing' : 'Close'}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {positions.length > 0 ? (
        <footer className="flex shrink-0 items-center justify-between border-t border-terminal-700/70 px-3 py-1.5 text-[10px] text-slate-500">
          <span>
            Total staked <span className="numeric text-slate-300">{money(totals.staked, currency)}</span>
          </span>
          <span>
            Breakeven covered by strategy: hard stops at{' '}
            <span className="numeric text-slate-300">
              {positions.filter((p) => p.hardStopPrice != null).length}/{positions.length}
            </span>
          </span>
        </footer>
      ) : null}
    </section>
  );
}

function EmptyState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 px-6 py-8 text-center">
      <Layers className="h-6 w-6 text-slate-700" />
      <p className="text-xs font-medium text-slate-500">No open positions</p>
      <p className="max-w-[280px] text-[10px] leading-relaxed text-slate-600">
        Arming Strategy 1 will place trades automatically when a validated zone is reached. You can also place a manual order
        from the strategy panel.
      </p>
    </div>
  );
}

function Th({ children, className, align }: { children: React.ReactNode; className?: string; align?: 'right' }) {
  return (
    <th className={cn('whitespace-nowrap py-1.5 font-medium', align === 'right' ? 'text-right' : 'text-left', className)}>
      {children}
    </th>
  );
}
