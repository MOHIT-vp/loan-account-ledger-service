'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { createContext, useContext, useEffect } from 'react';
import type { User } from '@/lib/types';

const SessionContext = createContext<User | null>(null);

export function useUser(): User | null {
  return useContext(SessionContext);
}

async function fetchSession(): Promise<User | null> {
  const res = await fetch('/api/session', { cache: 'no-store' });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error('Session check failed');
  return (await res.json()).user as User;
}

/** Loads the signed-in user (verified by the API) and redirects to sign-in when there is none. */
export function SessionGate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const q = useQuery({ queryKey: ['session'], queryFn: fetchSession, staleTime: 60_000 });
  useEffect(() => {
    if (q.isSuccess && !q.data) router.replace(`/login?next=${encodeURIComponent(window.location.pathname)}`);
  }, [q.isSuccess, q.data, router]);
  if (q.isError) return <p className="p-8 text-sm text-debit" role="alert">The console cannot reach the ledger service. Check that the API is running, then reload.</p>;
  if (!q.data) return <p className="p-8 text-sm text-ink-soft" role="status">Checking your session…</p>;
  return <SessionContext.Provider value={q.data}>{children}</SessionContext.Provider>;
}

export function useSignOut() {
  const qc = useQueryClient();
  return async () => {
    await fetch('/api/session', { method: 'DELETE', headers: { 'x-ledger-csrf': '1' } });
    qc.clear();
    // Full reload on purpose: drops every cached query of the signed-out user.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign('/login');
  };
}
