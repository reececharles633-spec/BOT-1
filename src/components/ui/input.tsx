import * as React from 'react';
import { cn } from '@/lib/cn';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'h-8 w-full rounded-md border border-terminal-600 bg-terminal-850 px-2 text-xs text-slate-200 placeholder:text-slate-600',
        'focus:border-accent/60 focus:outline-none focus:ring-1 focus:ring-accent/40 disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, children, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        'h-8 w-full cursor-pointer appearance-none rounded-md border border-terminal-600 bg-terminal-850 bg-[length:10px] bg-[right_8px_center] bg-no-repeat px-2 pr-6 text-xs text-slate-200',
        'bg-[url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 12 12%27%3E%3Cpath d=%27M2 4l4 4 4-4%27 fill=%27none%27 stroke=%27%2364748b%27 stroke-width=%271.5%27/%3E%3C/svg%3E")]',
        'focus:border-accent/60 focus:outline-none focus:ring-1 focus:ring-accent/40 disabled:opacity-50',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  ),
);
Select.displayName = 'Select';

export function NumberField({
  label,
  hint,
  suffix,
  value,
  min,
  max,
  step = 1,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  suffix?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const [draft, setDraft] = React.useState(String(value));
  const focused = React.useRef(false);

  React.useEffect(() => {
    if (!focused.current) setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.max(min ?? -Number.MAX_SAFE_INTEGER, parsed));
    onChange(clamped);
    setDraft(String(clamped));
  };

  return (
    <label className="block">
      <span className="field-label">{label}</span>
      <span className="relative block">
        <input
          type="number"
          inputMode="decimal"
          className="numeric h-8 w-full rounded-md border border-terminal-600 bg-terminal-850 px-2 text-xs text-slate-100 focus:border-accent/60 focus:outline-none focus:ring-1 focus:ring-accent/40 disabled:opacity-50"
          value={draft}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onFocus={() => {
            focused.current = true;
          }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => {
            focused.current = false;
            commit(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
        {suffix ? (
          <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] uppercase text-slate-500">
            {suffix}
          </span>
        ) : null}
      </span>
      {hint ? <span className="field-hint block">{hint}</span> : null}
    </label>
  );
}
