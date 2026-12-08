import { useEffect, useMemo, useRef, useState } from 'react';
import { Terminal, ArrowDownToLine, Trash2 } from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import type { LogEntry, LogFilter } from '@/types/trading';
import { timeWithMs } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';

const FILTERS: LogFilter[] = ['All', 'Trades', 'Errors', 'System'];

const TRADE_LEVELS = new Set<LogEntry['level']>(['ORDER', 'STRAT1']);
const ERROR_LEVELS = new Set<LogEntry['level']>(['ERROR', 'RISK']);
const SYSTEM_LEVELS = new Set<LogEntry['level']>(['INFO', 'AUTH', 'SYSTEM', 'TICK']);

export function LogsPanel() {
  const logs = useWorkstation((s) => s.logs);
  const filter = useWorkstation((s) => s.logFilter);
  const setFilter = useWorkstation((s) => s.setLogFilter);
  const clearLogs = useWorkstation((s) => s.clearLogs);

  const [autoscroll, setAutoscroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const visible = useMemo(() => {
    const predicate =
      filter === 'All'
        ? () => true
        : filter === 'Trades'
          ? (l: LogEntry) => TRADE_LEVELS.has(l.level)
          : filter === 'Errors'
            ? (l: LogEntry) => ERROR_LEVELS.has(l.level)
            : (l: LogEntry) => SYSTEM_LEVELS.has(l.level);
    return logs.filter(predicate);
  }, [logs, filter]);

  useEffect(() => {
    if (!autoscroll) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, autoscroll]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setAutoscroll(atBottom);
  };

  return (
    <section className="panel lg:min-h-0">
      <header className="panel-header">
        <span className="panel-title">
          <Terminal className="h-3.5 w-3.5" />
          Terminal
        </span>
        <div className="flex items-center gap-1">
          <div className="flex overflow-hidden rounded border border-terminal-600">
            {FILTERS.map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={cn(
                  'h-6 px-2 text-[10px] font-semibold transition-colors',
                  filter === f ? 'bg-accent/20 text-accent' : 'text-slate-500 hover:bg-terminal-750 hover:text-slate-300',
                )}
                aria-pressed={filter === f}
              >
                {f}
              </button>
            ))}
          </div>
          <Button
            variant="ghost"
            size="iconSm"
            onClick={() => setAutoscroll((v) => !v)}
            title={autoscroll ? 'Pause auto-scroll' : 'Resume auto-scroll'}
            className={autoscroll ? 'text-accent' : ''}
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="iconSm" onClick={clearLogs} title="Clear logs">
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-terminal-950/60 px-2 py-1.5 font-mono text-[11px] leading-[1.55] max-lg:max-h-[45vh]"
        role="log"
        aria-live="polite"
      >
        {visible.length === 0 ? (
          <div className="px-1 py-2 text-[10px] text-slate-600">
            {filter === 'All' ? 'Awaiting events…' : `No ${filter.toLowerCase()} events yet.`}
          </div>
        ) : (
          visible.map((entry) => (
            <div key={entry.id} className="flex gap-2">
              <span className="shrink-0 text-slate-700">{timeWithMs(entry.at)}</span>
              <span className={cn('shrink-0 font-semibold', levelColor(entry.level))}>[{entry.level}]</span>
              <span className={cn('break-words', levelTextColor(entry.level))}>{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

function levelColor(level: LogEntry['level']): string {
  switch (level) {
    case 'ERROR':
      return 'text-bear';
    case 'RISK':
      return 'text-amberish';
    case 'ORDER':
      return 'text-accent';
    case 'STRAT1':
      return 'text-violet-400';
    case 'AUTH':
      return 'text-emerald-400';
    case 'TICK':
      return 'text-slate-500';
    default:
      return 'text-slate-400';
  }
}

function levelTextColor(level: LogEntry['level']): string {
  switch (level) {
    case 'ERROR':
      return 'text-bear/90';
    case 'RISK':
      return 'text-amberish/90';
    case 'ORDER':
      return 'text-slate-200';
    case 'STRAT1':
      return 'text-violet-200/90';
    case 'TICK':
      return 'text-slate-600';
    default:
      return 'text-slate-400';
  }
}
