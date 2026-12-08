import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

interface StatCardProps {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: 'neutral' | 'bull' | 'bear' | 'accent' | 'amber';
  className?: string;
  title?: string;
}

const TONES: Record<NonNullable<StatCardProps['tone']>, string> = {
  neutral: 'text-slate-100',
  bull: 'text-bull',
  bear: 'text-bear',
  accent: 'text-accent',
  amber: 'text-amberish',
};

export function StatCard({ label, value, sub, tone = 'neutral', className, title }: StatCardProps) {
  return (
    <div
      className={cn(
        'rounded-lg border border-terminal-700/80 bg-terminal-900/70 px-2.5 py-2',
        className,
      )}
      title={title}
    >
      <div className="truncate text-[9px] font-medium uppercase tracking-[0.12em] text-slate-500">{label}</div>
      <div className={cn('numeric mt-0.5 truncate text-sm font-semibold leading-tight', TONES[tone])}>{value}</div>
      {sub ? <div className="mt-0.5 truncate text-[10px] text-slate-500">{sub}</div> : null}
    </div>
  );
}

export function toneForNumber(value: number): NonNullable<StatCardProps['tone']> {
  if (value > 0) return 'bull';
  if (value < 0) return 'bear';
  return 'neutral';
}
