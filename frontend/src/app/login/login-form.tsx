'use client';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';

export function LoginForm() {
  const params = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ledger-csrf': '1' },
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (res.status === 429) setError(`Too many attempts. Try again in ${res.headers.get('retry-after') ?? 'a few'} seconds.`);
        else if (res.status === 401) setError('That e-mail and password do not match an active user.');
        else if (res.status === 400) setError('Enter a valid e-mail and a password of at least 8 characters.');
        else setError(body.message ?? 'Sign-in failed.');
        return;
      }
      const next = params.get('next');
      window.location.assign(next && next.startsWith('/') && !next.startsWith('//') ? next : '/');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="w-full max-w-sm" noValidate>
      <h1 className="text-[22px] font-semibold">Sign in</h1>
      <p className="mt-1 text-sm text-ink-soft">Use your loan officer, manager or auditor account.</p>
      <div className="mt-6 grid gap-4">
        <Field label="E-mail" htmlFor="email">
          <Input id="email" name="email" type="email" autoComplete="username" required />
        </Field>
        <Field label="Password" htmlFor="password">
          <Input id="password" name="password" type="password" autoComplete="current-password" required />
        </Field>
        {error ? <p role="alert" className="rounded-md bg-debit-soft px-3 py-2 text-[13px] text-debit">{error}</p> : null}
        <Button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
      </div>
    </form>
  );
}
