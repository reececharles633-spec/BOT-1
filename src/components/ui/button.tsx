import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/cn';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-xs font-semibold transition-colors disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent',
  {
    variants: {
      variant: {
        default: 'bg-terminal-700 text-slate-100 hover:bg-terminal-600 border border-terminal-600',
        primary: 'bg-accent/15 text-accent border border-accent/40 hover:bg-accent/25',
        bull: 'bg-bull/15 text-bull border border-bull/40 hover:bg-bull/25',
        bear: 'bg-bear/15 text-bear border border-bear/40 hover:bg-bear/25',
        danger: 'bg-red-600 text-white border border-red-500 hover:bg-red-500 shadow-[0_0_18px_-4px_rgba(239,68,68,0.7)]',
        ghost: 'text-slate-400 hover:text-slate-100 hover:bg-terminal-750',
        outline: 'border border-terminal-600 text-slate-300 hover:bg-terminal-750 hover:text-slate-100',
      },
      size: {
        default: 'h-8 px-3',
        sm: 'h-7 px-2 text-[11px]',
        xs: 'h-6 px-1.5 text-[10px]',
        lg: 'h-10 px-4 text-sm',
        icon: 'h-8 w-8',
        iconSm: 'h-6 w-6',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, loading, children, disabled, ...props }, ref) => (
    <button
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? (
        <span className="h-3 w-3 animate-spin rounded-full border border-current border-t-transparent" aria-hidden />
      ) : null}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';

export { buttonVariants };
