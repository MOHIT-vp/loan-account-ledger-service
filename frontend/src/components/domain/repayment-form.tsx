'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { formatPaise, rupeesToPaise } from '@/lib/money';

interface Posted { id: string; amountPaise: string; outOfOrder: boolean; loanStatus: string; allocations: { installmentSeq: number; component: string; amountPaise: string }[] }

function localNow(): string {
  const d = new Date();
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

/**
 * Posts one repayment. The idempotency key is created once per form and reused if the user
 * retries after an error, so a retried submission can never post twice.
 */
export function RepaymentForm({ loanId, payoffPaise, onDone }: { loanId: string; payoffPaise?: string; onDone?: (r: Posted) => void }) {
  const qc = useQueryClient();
  const [key] = useState(() => newIdempotencyKey('ui-repay'));
  const [eventId, setEventId] = useState(() => `ui-${crypto.randomUUID().slice(0, 18)}`);
  const [amount, setAmount] = useState('');
  const [when, setWhen] = useState(localNow);
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Posted | null>(null);
  const paise = rupeesToPaise(amount);

  const m = useMutation({
    mutationFn: () =>
      api<Posted>(`/loans/${loanId}/repayments`, {
        method: 'POST',
        idempotencyKey: key,
        body: { amountPaise: paise, eventId, occurredAt: new Date(when).toISOString(), ...(reference.trim() ? { reference: reference.trim() } : {}) },
      }),
    onSuccess: (r) => {
      setResult(r);
      for (const k of [['loan', loanId], ['balance', loanId], ['schedule', loanId], ['repayments'], ['journal'], ['summary'], ['overdue']]) qc.invalidateQueries({ queryKey: k });
      onDone?.(r);
    },
    onError: (e) => setError(e instanceof ApiError ? (e.code === 'OVERPAYMENT' ? `That is more than the ${formatPaise((e.details as { totalOutstandingPaise?: string })?.totalOutstandingPaise)} outstanding. Overpayments are not accepted.` : e.message) : 'The repayment could not be posted.'),
  });

  if (result) {
    return (
      <div className="grid gap-3 text-sm" role="status">
        <p className="font-medium text-credit">Posted {formatPaise(result.amountPaise)}{result.outOfOrder ? ' (arrived out of order)' : ''}.</p>
        <ul className="grid gap-1 text-[13px]">
          {result.allocations.map((a, i) => (
            <li key={i} className="flex justify-between"><span className="text-ink-soft">Instalment {a.installmentSeq}, {a.component.toLowerCase().replace('_', ' ')}</span><span className="amount">{formatPaise(a.amountPaise)}</span></li>
          ))}
        </ul>
        {result.loanStatus === 'CLOSED' ? <p className="text-[13px]">The loan is now fully repaid and closed.</p> : null}
      </div>
    );
  }

  return (
    <form
      className="grid gap-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        if (!paise) return setError('Enter a positive amount in rupees, up to two decimals.');
        if (!/^[A-Za-z0-9._:-]{1,100}$/.test(eventId)) return setError('The payment reference id may use letters, digits and . _ : - only.');
        m.mutate();
      }}
    >
      <Field label="Amount (₹)" htmlFor="ramount" hint={paise ? `= ${formatPaise(paise)}${payoffPaise ? `, payoff is ${formatPaise(payoffPaise)}` : ''}` : payoffPaise ? `Payoff today is ${formatPaise(payoffPaise)}` : undefined}>
        <Input id="ramount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
      </Field>
      <Field label="Paid at" htmlFor="rwhen" hint="When the borrower actually paid. Earlier times are accepted and flagged as out of order.">
        <Input id="rwhen" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
      </Field>
      <Field label="Payment event id" htmlFor="revent" hint="Unique id from the payment channel. Re-sending the same id never posts twice.">
        <Input id="revent" value={eventId} onChange={(e) => setEventId(e.target.value)} />
      </Field>
      <Field label="Channel reference (optional)" htmlFor="rref"><Input id="rref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
      {error ? <p role="alert" className="text-[13px] text-debit">{error}</p> : null}
      <Button type="submit" disabled={m.isPending}>{m.isPending ? 'Posting…' : m.isError ? 'Retry posting' : 'Post repayment'}</Button>
    </form>
  );
}
