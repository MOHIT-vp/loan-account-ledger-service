'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field, Textarea } from '@/components/ui/input';
import { api, ApiError } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import type { Repayment } from '@/lib/types';

export function ReverseForm({ repayment, onDone }: { repayment: Repayment; onDone: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () => api<{ loanReopened: boolean }>(`/repayments/${repayment.id}/reversal`, { method: 'POST', body: { reason: reason.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries();
      onDone();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'The reversal failed; nothing was changed.'),
  });
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (reason.trim().length < 10) return setError('Explain the reversal in at least 10 characters.');
        setError(null);
        m.mutate();
      }}
    >
      <p className="text-[13px] text-ink-soft">
        Reversing {formatPaise(repayment.amountPaise)} (event {repayment.externalEventId}) posts a compensating journal and restores what the borrower owes. The original entries stay in the ledger. If the loan was closed, it reopens. This cannot be undone.
      </p>
      <Field label="Reason" htmlFor="reason" hint="Recorded permanently in the audit trail.">
        <Textarea id="reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="For example: payment bounced, bank returned the credit" />
      </Field>
      {error ? <p role="alert" className="text-[13px] text-debit">{error}</p> : null}
      <Button type="submit" variant="danger" disabled={m.isPending}>{m.isPending ? 'Reversing…' : 'Reverse repayment'}</Button>
    </form>
  );
}
