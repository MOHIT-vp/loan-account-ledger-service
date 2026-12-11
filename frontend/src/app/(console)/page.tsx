'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { PageTitle } from '@/components/app/shell';
import { useUser } from '@/components/app/session';
import { CollectionsChart } from '@/components/domain/collections-chart';
import { Money } from '@/components/domain/money';
import { AuditActionBadge, LoanStatusBadge } from '@/components/domain/status';
import { Button } from '@/components/ui/button';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { Empty, ErrorState, Loading } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { api, type Page } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import { can, ROLE_LABEL, type AuditLog, type Loan, type Reconciliation, type Summary } from '@/lib/types';
import { formatDateTime } from '@/lib/format';

function Figure({ label, value, note }: { label: string; value: React.ReactNode; note?: React.ReactNode }) {
  return (
    <div className="px-5 py-4">
      <p className="text-[13px] text-ink-soft">{label}</p>
      <p className="mt-1 text-xl font-semibold">{value}</p>
      {note ? <p className="mt-0.5 text-[12px] text-ink-faint">{note}</p> : null}
    </div>
  );
}

export default function Overview() {
  const user = useUser();
  const summary = useQuery({ queryKey: ['summary'], queryFn: () => api<Summary>('/reports/portfolio-summary') });
  const s = summary.data;
  return (
    <>
      <PageTitle
        title="Overview"
        actions={
          can.createLoan(user?.role) ? (
            <>
              <Button variant="outline" asChild><Link href="/borrowers?new=1">Add borrower</Link></Button>
              <Button asChild><Link href="/loans/new">New loan</Link></Button>
            </>
          ) : null
        }
      >
        {user ? `${ROLE_LABEL[user.role]} view. ` : ''}Figures are computed by the ledger service from posted journal entries{s ? `, as of ${s.asOf}` : ''}.
      </PageTitle>

      {summary.isLoading ? <Panel><Loading /></Panel> : summary.isError ? <Panel><ErrorState error={summary.error} retry={() => summary.refetch()} /></Panel> : s ? (
        <div className="grid grid-cols-1 gap-5">
          <Panel className="grid divide-y divide-rule sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <Figure label="Total receivable" value={<Money paise={s.receivables.totalPaise} />} note={<>Principal <Money paise={s.receivables.principalPaise} /></>} />
            <Figure label="Collected, last 30 days" value={<Money paise={s.collections.last30DaysPaise} />} note={`${s.collections.repayments.toLocaleString('en-IN')} repayments to date, excluding reversed`} />
            <Figure label="Overdue instalments" value={<span className={s.overdue.installments ? 'text-debit' : ''}>{s.overdue.installments.toLocaleString('en-IN')}</span>} note={<>{s.overdue.loans} loans, <Money paise={s.overdue.contractualOverduePaise} /> contractual</>} />
            <Figure label="Loans" value={s.loans.total.toLocaleString('en-IN')} note={`${s.loans.ACTIVE} active, ${s.loans.CLOSED} closed, ${s.loans.CREATED} awaiting disbursement`} />
          </Panel>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <Panel>
              <PanelHeader title="Collections" description="Net of reversed repayments, by value date" />
              <div className="p-5"><CollectionsChart days={s.collections.daily} /></div>
            </Panel>
            <Panel>
              <PanelHeader title="Days past due" description="Unpaid instalments of active loans" actions={<Button variant="ghost" size="sm" asChild><Link href="/overdue">Open list</Link></Button>} />
              <ul className="grid gap-3 p-5">
                {Object.entries(s.overdue.buckets).map(([bucket, n]) => {
                  const max = Math.max(1, ...Object.values(s.overdue.buckets));
                  return (
                    <li key={bucket} className="grid grid-cols-[84px_1fr_48px] items-center gap-3 text-[13px]">
                      <span className="whitespace-nowrap text-ink-soft">{bucket} days</span>
                      <span className="h-2 rounded-full bg-paper"><span className="block h-2 rounded-full bg-late" style={{ width: `${(n / max) * 100}%` }} /></span>
                      <span className="amount text-right">{n}</span>
                    </li>
                  );
                })}
              </ul>
            </Panel>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Panel>
              <PanelHeader title="Income recognised" />
              <dl className="grid gap-2 p-5 text-sm">
                <div className="flex justify-between"><dt className="text-ink-soft">Contractual interest</dt><dd><Money paise={s.income.contractualInterestPaise} /></dd></div>
                <div className="flex justify-between"><dt className="text-ink-soft">Overdue interest</dt><dd><Money paise={s.income.overdueInterestPaise} /></dd></div>
                <div className="flex justify-between"><dt className="text-ink-soft">Penalties</dt><dd><Money paise={s.income.penaltyPaise} /></dd></div>
                <div className="flex justify-between border-t border-rule pt-2"><dt className="text-ink-soft">Reversed repayments</dt><dd>{s.collections.reversedRepayments} (<Money paise={s.collections.reversedPaise} />)</dd></div>
              </dl>
            </Panel>
            {user?.role === 'LOAN_OFFICER' ? <PendingLoans title="Loans awaiting disbursement" /> : <LedgerHealth />}
          </div>
          {user?.role === 'MANAGER' ? <PendingLoans title="Ready to disburse" /> : null}
          {user?.role === 'AUDITOR' ? <RecentAudit /> : null}
        </div>
      ) : null}
    </>
  );
}

function PendingLoans({ title }: { title: string }) {
  const q = useQuery({ queryKey: ['loans', 'CREATED', 1], queryFn: () => api<Page<Loan>>('/loans?status=CREATED&pageSize=6') });
  return (
    <Panel>
      <PanelHeader title={title} />
      {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} /> : !q.data?.data.length ? <Empty title="No loans are waiting">New loans appear here until a manager disburses them.</Empty> : (
        <Table>
          <tbody>
            {q.data.data.map((l) => (
              <tr key={l.id}>
                <Td><Link className="font-medium text-ledger hover:underline" href={`/loans/${l.id}`}>{l.loanNumber}</Link><p className="text-[12px] text-ink-faint">{l.borrower?.fullName}</p></Td>
                <Td><LoanStatusBadge status={l.status} /></Td>
                <Num><Money paise={l.principalPaise} /></Num>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}

function LedgerHealth() {
  const q = useQuery({ queryKey: ['reconciliation'], queryFn: () => api<Reconciliation>('/ledger/reconciliation') });
  return (
    <Panel>
      <PanelHeader title="Ledger health" actions={<Button variant="ghost" size="sm" asChild><Link href="/reconciliation">Trial balance</Link></Button>} />
      {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} /> : q.data ? (
        <dl className="grid gap-2 p-5 text-sm">
          <div className="flex justify-between"><dt className="text-ink-soft">Debits equal credits</dt><dd className={q.data.trialBalance.balanced ? 'text-credit' : 'text-debit'}>{q.data.trialBalance.balanced ? 'Yes' : 'No'} ({formatPaise(q.data.trialBalance.differencePaise)} difference)</dd></div>
          <div className="flex justify-between"><dt className="text-ink-soft">Journals posted</dt><dd className="amount">{q.data.trialBalance.journalTransactionCount.toLocaleString('en-IN')}</dd></div>
          <div className="flex justify-between"><dt className="text-ink-soft">Loans reconciled</dt><dd className="amount">{q.data.loans.loansReconciled} of {q.data.loans.loansChecked}</dd></div>
          <div className="flex justify-between"><dt className="text-ink-soft">Unbalanced journals</dt><dd className="amount">{q.data.trialBalance.unbalancedTransactionCount}</dd></div>
        </dl>
      ) : null}
    </Panel>
  );
}

function RecentAudit() {
  const q = useQuery({ queryKey: ['audit', 'recent'], queryFn: () => api<Page<AuditLog>>('/audit-logs?pageSize=8') });
  return (
    <Panel>
      <PanelHeader title="Latest audit events" actions={<Button variant="ghost" size="sm" asChild><Link href="/audit">Audit trail</Link></Button>} />
      {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} /> : (
        <Table>
          <thead><tr><Th>When</Th><Th>Action</Th><Th>Actor</Th><Th>Entity</Th></tr></thead>
          <tbody>
            {q.data?.data.map((a) => (
              <tr key={a.id}><Td className="whitespace-nowrap text-ink-soft">{formatDateTime(a.createdAt)}</Td><Td><AuditActionBadge action={a.action} /></Td><Td>{a.actorRole}</Td><Td className="max-w-[260px] truncate text-ink-soft">{a.entityType} {a.entityId}</Td></tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}
