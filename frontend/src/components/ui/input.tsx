import * as React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      'h-9 w-full rounded-md border border-rule-strong bg-sheet px-3 text-sm text-ink placeholder:text-ink-faint focus-visible:border-ledger disabled:opacity-60 aria-[invalid=true]:border-debit',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...props }, ref) => (
  <select ref={ref} className={cn('h-9 w-full rounded-md border border-rule-strong bg-sheet px-2 text-sm text-ink focus-visible:border-ledger', className)} {...props} />
));
Select.displayName = 'Select';

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn('min-h-20 w-full rounded-md border border-rule-strong bg-sheet px-3 py-2 text-sm text-ink focus-visible:border-ledger', className)} {...props} />
));
Textarea.displayName = 'Textarea';

export function Field({ label, htmlFor, hint, error, children }: { label: string; htmlFor: string; hint?: string; error?: string | null; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={htmlFor} className="text-[13px] font-medium text-ink">{label}</label>
      {children}
      {error ? <p className="text-[13px] text-debit" role="alert">{error}</p> : hint ? <p className="text-[13px] text-ink-faint">{hint}</p> : null}
    </div>
  );
}
