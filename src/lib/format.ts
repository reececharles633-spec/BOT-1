import { cn } from '@/lib/cn';

/** Format money with a fixed currency symbol position and thousands separators. */
export function money(value: number, currency = 'USD', digits = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  const symbols: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', AUD: 'A$', BTC: '₿', ETH: 'Ξ' };
  const sym = symbols[currency];
  const formatted = safe.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return sym ? `${safe < 0 ? '-' : ''}${sym}${formatted.replace('-', '')}` : `${formatted} ${currency}`;
}

/** Signed money with an explicit + for positives. */
export function signedMoney(value: number, currency = 'USD', digits = 2): string {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${money(value, currency, digits)}`;
}

export function signedNumber(value: number, digits = 2): string {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${value.toFixed(digits)}`;
}

export function price(value: number, pipSize = 2): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(pipSize);
}

export function timeOnly(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

export function timeWithMs(ts: number): string {
  const d = new Date(ts);
  const base = d.toLocaleTimeString('en-GB', { hour12: false });
  return `${base}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function dateTime(ts: number): string {
  return new Date(ts).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function pnlClass(value: number): string {
  if (value > 0.00001) return 'text-bull';
  if (value < -0.00001) return 'text-bear';
  return 'text-slate-400';
}

export function outcomeClass(outcome: string): string {
  return outcome === 'WIN'
    ? 'border-bull/40 bg-bull/10 text-bull'
    : outcome === 'LOSS'
      ? 'border-bear/40 bg-bear/10 text-bear'
      : 'border-slate-600 bg-slate-700/30 text-slate-300';
}

export function cx(...values: Array<string | false | null | undefined>): string {
  return cn(values.filter(Boolean).join(' '));
}
