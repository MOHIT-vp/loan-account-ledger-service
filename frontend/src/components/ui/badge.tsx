import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badge = cva('inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium', {
  variants: {
    tone: {
      neutral: 'bg-paper text-ink-soft ring-1 ring-rule ring-inset',
      blue: 'bg-ledger-soft text-ledger',
      green: 'bg-credit-soft text-credit',
      red: 'bg-debit-soft text-debit',
      amber: 'bg-late-soft text-late',
    },
  },
  defaultVariants: { tone: 'neutral' },
});

export function Badge({ className, tone, ...props }: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badge>) {
  return <span className={cn(badge({ tone }), className)} {...props} />;
}
