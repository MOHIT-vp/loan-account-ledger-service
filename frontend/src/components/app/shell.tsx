'use client';
import { AlarmClock, BookOpenCheck, FileClock, Landmark, LayoutDashboard, LogOut, Menu, Receipt, Scale, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { can, ROLE_LABEL, type Role } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useSignOut, useUser } from './session';

const NAV: { href: string; label: string; icon: typeof Landmark; show?: (r?: Role) => boolean }[] = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/borrowers', label: 'Borrowers', icon: Users },
  { href: '/loans', label: 'Loans', icon: Landmark },
  { href: '/repayments', label: 'Repayments', icon: Receipt },
  { href: '/overdue', label: 'Overdue', icon: AlarmClock },
  { href: '/ledger', label: 'Journal', icon: BookOpenCheck, show: can.viewLedger },
  { href: '/reconciliation', label: 'Trial balance', icon: Scale, show: can.viewLedger },
  { href: '/audit', label: 'Audit trail', icon: FileClock, show: can.viewAudit },
];

export function Shell({ children }: { children: React.ReactNode }) {
  const user = useUser();
  const path = usePathname();
  const signOut = useSignOut();
  const [open, setOpen] = useState(false);
  const active = (href: string) => (href === '/' ? path === '/' : path.startsWith(href));
  const nav = (
    <nav aria-label="Main" className="grid gap-0.5">
      {NAV.filter((n) => !n.show || n.show(user?.role)).map((n) => (
        <Link
          key={n.href}
          href={n.href}
          onClick={() => setOpen(false)}
          aria-current={active(n.href) ? 'page' : undefined}
          className={cn(
            'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-[#c9d3e6] hover:bg-white/8 hover:text-white',
            active(n.href) && 'bg-white/12 font-medium text-white',
          )}
        >
          <n.icon className="size-4" aria-hidden />
          {n.label}
        </Link>
      ))}
    </nav>
  );
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[232px_1fr]">
      <aside className={cn('fixed inset-y-0 left-0 z-30 flex w-[232px] flex-col bg-ink px-3 py-4 text-white transition-transform lg:sticky lg:top-0 lg:h-screen lg:translate-x-0', open ? 'translate-x-0' : '-translate-x-full')}>
        <Link href="/" className="mb-6 flex items-center gap-2 px-2.5">
          <span aria-hidden className="grid size-7 place-items-center rounded bg-white text-[13px] font-bold text-ink">₹</span>
          <span className="leading-tight">
            <span className="block text-sm font-semibold">Loan Ledger</span>
            <span className="block text-[11px] text-[#9aa8c2]">Servicing console</span>
          </span>
        </Link>
        {nav}
        <div className="mt-auto border-t border-white/10 px-2.5 pt-3">
          <p className="truncate text-[13px] text-white" data-testid="current-user">{user?.email}</p>
          <p className="text-[12px] text-[#9aa8c2]">{user ? ROLE_LABEL[user.role] : ''}</p>
          <button onClick={signOut} className="mt-2 flex items-center gap-2 text-[13px] text-[#c9d3e6] hover:text-white">
            <LogOut className="size-3.5" aria-hidden /> Sign out
          </button>
        </div>
      </aside>
      {open ? <div className="fixed inset-0 z-20 bg-ink/40 lg:hidden" onClick={() => setOpen(false)} aria-hidden /> : null}
      <div className="min-w-0">
        <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-rule bg-paper/95 px-4 py-2 backdrop-blur lg:hidden">
          <button className="rounded p-1.5 hover:bg-rule/50" onClick={() => setOpen(true)} aria-label="Open navigation">
            <Menu className="size-5" />
          </button>
          <span className="text-sm font-semibold">Loan Ledger</span>
        </div>
        <main className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 lg:px-8">{children}</main>
      </div>
    </div>
  );
}

export function PageTitle({ title, children, actions }: { title: string; children?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-[22px] font-semibold">{title}</h1>
        {children ? <p className="mt-1 max-w-[70ch] text-sm text-ink-soft">{children}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

