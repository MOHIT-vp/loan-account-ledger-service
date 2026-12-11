import { formatPaise, percentOf } from '@/lib/money';
import type { Balance } from '@/lib/types';

/** Outstanding amounts as a single stacked bar plus a legend; every figure comes from the API. */
export function BalanceBreakdown({ balance }: { balance: Balance }) {
  const parts = [
    { label: 'Principal', value: balance.principalOutstandingPaise, color: 'bg-ledger' },
    { label: 'Interest receivable', value: balance.interestReceivablePaise, color: 'bg-[#6f8fd8]' },
    { label: 'Penalty receivable', value: balance.penaltyReceivablePaise, color: 'bg-debit' },
    { label: 'Interest not yet due', value: balance.contractualInterestNotYetRecognisedPaise, color: 'bg-rule-strong' },
  ];
  const whole = balance.payoffAmountPaise;
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="text-[13px] text-ink-soft">Payoff amount today</span>
        <span className="amount text-xl font-semibold" data-testid="payoff">{formatPaise(whole)}</span>
      </div>
      <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-paper" aria-hidden>
        {parts.map((p) => <div key={p.label} className={p.color} style={{ width: `${percentOf(p.value, whole)}%` }} />)}
      </div>
      <dl className="mt-3 grid gap-1.5 text-[13px]">
        {parts.map((p) => (
          <div key={p.label} className="flex items-center justify-between">
            <dt className="flex items-center gap-2 text-ink-soft"><span className={`size-2 rounded-full ${p.color}`} aria-hidden />{p.label}</dt>
            <dd className="amount">{formatPaise(p.value)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[12px] text-ink-faint">Receivables are summed from posted ledger entries as of {balance.asOf}. Interest not yet due is contractual and is recognised on its due date or on collection.</p>
    </div>
  );
}
