'use client';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, XCircle } from 'lucide-react';
import { PageTitle } from '@/components/app/shell';
import { ACCOUNT_LABEL } from '@/components/domain/t-account';
import { Button } from '@/components/ui/button';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { ErrorState, Loading } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { api } from '@/lib/api';
import { formatPaise, percentOf } from '@/lib/money';
import type { Reconciliation } from '@/lib/types';

export default function ReconciliationPage() {
  const q = useQuery({ queryKey: ['reconciliation'], queryFn: () => api<Reconciliation>('/ledger/reconciliation') });
  if (q.isLoading) return <Panel><Loading label="Reconciling" /></Panel>;
  if (q.isError || !q.data) return <Panel><ErrorState error={q.error} retry={() => q.refetch()} /></Panel>;
  const { trialBalance: tb, loans } = q.data;
  const maxSide = tb.accounts.reduce((m, a) => [a.debitsPaise, a.creditsPaise].reduce((x, v) => (BigInt(v) > BigInt(x) ? v : x), m), '1');
  return (
    <>
      <PageTitle title="Trial balance and reconciliation" actions={<Button variant="outline" onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? 'Rechecking…' : 'Recheck now'}</Button>}>
        Computed live from every ledger entry, then each loan’s ledger balances are checked against its repayments, allocations and accrual records.
      </PageTitle>
      <Panel className="mb-5 flex flex-wrap items-center gap-x-8 gap-y-2 px-5 py-4" data-testid="recon-status">
        <span className={`flex items-center gap-2 text-base font-semibold ${q.data.reconciled ? 'text-credit' : 'text-debit'}`}>
          {q.data.reconciled ? <CheckCircle2 className="size-5" aria-hidden /> : <XCircle className="size-5" aria-hidden />}
          {q.data.reconciled ? 'Ledger reconciled' : 'Reconciliation differences found'}
        </span>
        <span className="text-sm text-ink-soft">Difference <strong className="amount text-ink">{formatPaise(tb.differencePaise)}</strong></span>
        <span className="text-sm text-ink-soft">{tb.journalTransactionCount.toLocaleString('en-IN')} journals, {tb.ledgerEntryCount.toLocaleString('en-IN')} entries, {tb.unbalancedTransactionCount} unbalanced</span>
        <span className="text-sm text-ink-soft">{loans.loansReconciled} of {loans.loansChecked} loans reconciled</span>
      </Panel>
      <Panel className="mb-5">
        <PanelHeader title="Trial balance" description="Debits and credits per account; bars are scaled to the largest side" />
        <Table>
          <thead><tr><Th>Account</Th><Th className="text-right">Debits</Th><Th className="hidden w-[28%] md:table-cell" aria-label="Debit and credit bars" /><Th className="text-right">Credits</Th><Th className="text-right">Balance</Th></tr></thead>
          <tbody>
            {tb.accounts.map((a) => (
              <tr key={a.code}>
                <Td><span className="font-medium">{ACCOUNT_LABEL[a.code] ?? a.name}</span><span className="block text-[12px] text-ink-faint">{a.type.toLowerCase()}, normally {a.normalBalance.toLowerCase()}</span></Td>
                <Num className="text-debit">{formatPaise(a.debitsPaise)}</Num>
                <Td className="hidden md:table-cell">
                  <div className="grid gap-1" aria-hidden>
                    <div className="h-1.5 rounded-full bg-debit/80" style={{ width: `${percentOf(a.debitsPaise, maxSide)}%` }} />
                    <div className="h-1.5 rounded-full bg-credit/80" style={{ width: `${percentOf(a.creditsPaise, maxSide)}%` }} />
                  </div>
                </Td>
                <Num className="text-credit">{formatPaise(a.creditsPaise)}</Num>
                <Num className="font-medium">{formatPaise(a.balancePaise)}</Num>
              </tr>
            ))}
            <tr className="bg-paper font-semibold">
              <Td>Total</Td><Num>{formatPaise(tb.totalDebitsPaise)}</Num><Td className="hidden md:table-cell" /><Num>{formatPaise(tb.totalCreditsPaise)}</Num><Num>{formatPaise(tb.differencePaise)}</Num>
            </tr>
          </tbody>
        </Table>
        <p className="border-t border-rule px-5 py-3 text-[12px] text-ink-soft">
          Balances are shown on each account’s normal side. The chart of accounts has no funding or capital account, so cash at bank goes negative when more has been lent out than collected.
        </p>
      </Panel>
      <Panel>
        <PanelHeader title="Loan-level checks" description={`Checks per loan: ${loans.checksPerLoan}`} />
        {loans.mismatches.length === 0 ? (
          <dl className="grid gap-x-8 gap-y-1.5 p-5 text-[13px] sm:grid-cols-2">
            {Object.entries(loans.totals).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4"><dt className="text-ink-soft">{k.replace(/Paise$/, '').replace(/([A-Z])/g, ' $1').toLowerCase()}</dt><dd className="amount">{formatPaise(v)}</dd></div>
            ))}
          </dl>
        ) : (
          <Table>
            <thead><tr><Th>Loan</Th><Th>Check</Th><Th className="text-right">Expected</Th><Th className="text-right">Actual</Th></tr></thead>
            <tbody>{loans.mismatches.map((m, i) => <tr key={i}><Td>{m.loanNumber}</Td><Td>{m.check}</Td><Num>{m.expected}</Num><Num>{m.actual}</Num></tr>)}</tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
