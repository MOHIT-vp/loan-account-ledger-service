import { Check, X } from 'lucide-react';
import { formatPaise, sumPaise } from '@/lib/money';
import type { Entry } from '@/lib/types';
import { cn } from '@/lib/utils';

export const ACCOUNT_LABEL: Record<string, string> = {
  CASH_BANK: 'Cash at bank',
  LOAN_PRINCIPAL_RECEIVABLE: 'Principal receivable',
  INTEREST_RECEIVABLE: 'Interest receivable',
  PENALTY_RECEIVABLE: 'Penalty receivable',
  INTEREST_INCOME: 'Interest income',
  OVERDUE_INTEREST_INCOME: 'Overdue interest income',
  PENALTY_INCOME: 'Penalty income',
};

/**
 * A journal drawn as a T-account: debits on the left, credits on the right, totals underneath.
 * Totals are summed from the entries the API returned, so a mismatch would be visible here,
 * but posting balance itself is guaranteed by the API and the database.
 */
export function TAccount({ entries, compact }: { entries: Entry[]; compact?: boolean }) {
  const debits = entries.filter((e) => e.direction === 'DEBIT');
  const credits = entries.filter((e) => e.direction === 'CREDIT');
  const dr = sumPaise(debits.map((e) => e.amountPaise));
  const cr = sumPaise(credits.map((e) => e.amountPaise));
  const balanced = dr === cr;
  const side = (list: Entry[], kind: 'debit' | 'credit') => (
    <ul className="grid content-start gap-1" aria-label={kind === 'debit' ? 'Debits' : 'Credits'}>
      {list.map((e) => (
        <li key={e.id} className="flex items-baseline justify-between gap-3">
          <span className={cn('text-ink-soft', compact ? 'text-[12px]' : 'text-[13px]')}>{ACCOUNT_LABEL[e.account.code] ?? e.account.code}</span>
          <span className={cn('amount font-medium', kind === 'debit' ? 'text-debit' : 'text-credit', compact ? 'text-[13px]' : 'text-sm')}>{formatPaise(e.amountPaise)}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="rounded-md border border-rule" data-testid="t-account">
      <div className="grid grid-cols-2 border-b-2 border-ink text-[12px] font-medium">
        <span className="px-3 py-1 text-debit">Debit</span>
        <span className="border-l-2 border-ink px-3 py-1 text-credit">Credit</span>
      </div>
      <div className="grid grid-cols-2">
        <div className="px-3 py-2">{side(debits, 'debit')}</div>
        <div className="border-l-2 border-ink px-3 py-2">{side(credits, 'credit')}</div>
      </div>
      <div className="grid grid-cols-2 border-t border-rule bg-paper text-[13px]">
        <span className="amount px-3 py-1.5 font-semibold">{formatPaise(dr)}</span>
        <span className="flex items-center justify-between border-l-2 border-ink px-3 py-1.5">
          <span className="amount font-semibold">{formatPaise(cr)}</span>
          <span className={cn('flex items-center gap-1 text-[12px]', balanced ? 'text-credit' : 'text-debit')} data-testid="balance-state">
            {balanced ? <Check className="size-3.5" aria-hidden /> : <X className="size-3.5" aria-hidden />}
            {balanced ? 'Balanced' : 'Unbalanced'}
          </span>
        </span>
      </div>
    </div>
  );
}
