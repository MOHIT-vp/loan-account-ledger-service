'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { api, ApiError } from '@/lib/api';
import type { Borrower } from '@/lib/types';

const PHONE = /^\+?[0-9]{8,15}$/;

export function BorrowerForm({ onCreated }: { onCreated: (b: Borrower) => void }) {
  const qc = useQueryClient();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const m = useMutation({
    mutationFn: (body: Record<string, string>) => api<Borrower>('/borrowers', { method: 'POST', body }),
    onSuccess: (b) => {
      qc.invalidateQueries({ queryKey: ['borrowers'] });
      qc.invalidateQueries({ queryKey: ['summary'] });
      onCreated(b);
    },
  });

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body: Record<string, string> = {};
    for (const k of ['fullName', 'phone', 'email', 'city', 'groupName']) {
      const v = String(f.get(k) ?? '').trim();
      if (v) body[k] = v;
    }
    const next: Record<string, string> = {};
    if (!body.fullName || body.fullName.length < 2) next.fullName = 'Enter the borrower’s full name.';
    if (!body.phone || !PHONE.test(body.phone)) next.phone = 'Enter 8–15 digits, optionally starting with +.';
    if (body.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email)) next.email = 'Enter a valid e-mail or leave it empty.';
    setErrors(next);
    if (Object.keys(next).length === 0) m.mutate(body);
  }

  return (
    <form onSubmit={submit} className="grid gap-3" noValidate>
      <Field label="Full name" htmlFor="fullName" error={errors.fullName}><Input id="fullName" name="fullName" maxLength={200} aria-invalid={!!errors.fullName} /></Field>
      <Field label="Mobile number" htmlFor="phone" error={errors.phone}><Input id="phone" name="phone" inputMode="tel" placeholder="+919800000000" aria-invalid={!!errors.phone} /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="E-mail (optional)" htmlFor="email" error={errors.email}><Input id="email" name="email" type="email" /></Field>
        <Field label="City (optional)" htmlFor="city"><Input id="city" name="city" maxLength={100} /></Field>
      </div>
      <Field label="Group (optional)" htmlFor="groupName" hint="Joint-liability group for weekly group loans"><Input id="groupName" name="groupName" maxLength={100} /></Field>
      {m.error ? <p role="alert" className="text-[13px] text-debit">{m.error instanceof ApiError ? m.error.message : 'Could not add the borrower.'}</p> : null}
      <Button type="submit" disabled={m.isPending}>{m.isPending ? 'Adding…' : 'Add borrower'}</Button>
    </form>
  );
}
