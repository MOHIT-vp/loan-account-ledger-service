'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use, useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { useUser } from '@/components/app/session';
import { BalanceBreakdown } from '@/components/domain/balance-breakdown';
import { Money } from '@/components/domain/money';
import { RepaymentForm } from '@/components/domain/repayment-form';
import { ReverseForm } from '@/components/domain/reverse-form';
import { ScheduleTable } from '@/components/domain/schedule-table';
import { JournalTypeBadge, LoanStatusBadge } from '@/components/domain/status';
import { TAccount } from '@/components/domain/t-account';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/input';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api, ApiError, type Page } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import { can, type Balance, type Journal, type Loan, type Repayment, type Schedule } from '@/lib/types';
import { formatDateTime, formatDate } from '@/lib/format';

export default function LoanPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const user = useUser();
  const loan = useQuery({ queryKey: ['loan', id], queryFn: () => api<Loan & { borrower?: { fullName: string } }>(`/loans/${id}`) });
  const balance = useQuery({ queryKey: ['balance', id], queryFn: () => api<Balance>(`/loans/${id}/balance`) });
  const schedule = useQuery({ queryKey: ['schedule', id], queryFn: () => api<Schedule>(`/loans/${id}/schedule`) });
  const [repayOpen, setRepayOpen] = useState(false);

  if (loan.isLoading) return <Panel><Loading /></Panel>;
  if (loan.isError || !loan.data) return <Panel><ErrorState error={loan.error} retry={() => loan.refetch()} /></Panel>;
  const l = loan.data;
  return (
    <>
      <PageTitle
        title={l.loanNumber}
        actions={
          <>
            <LoanStatusBadge status={l.status} />
            {l.status === 'CREATED' && can.disburse(user?.role) ? <DisburseButton loanId={id} /> : null}
            {l.status === 'ACTIVE' && can.postRepayment(user?.role) ? (
              <Dialog open={repayOpen} onOpenChange={setRepayOpen}>
                <DialogTrigger asChild><Button>Post repayment</Button></DialogTrigger>
                <DialogContent title="Post repayment" description={`${l.loanNumber}. Allocated oldest instalment first: penalty, overdue interest, interest, then principal.`}>
                  <RepaymentForm loanId={id} payoffPaise={balance.data?.payoffAmountPaise} />
                </DialogContent>
              </Dialog>
            ) : null}
          </>
        }
      >
        <Link className="text-ledger hover:underline" href={`/borrowers/${l.borrowerId}`}>{(l as { borrower?: { fullName: string } }).borrower?.fullName ?? 'Borrower'}</Link>
        {' '}— {formatPaise(l.principalPaise)} over {l.termCount} {l.frequency === 'WEEKLY' ? 'weeks' : 'months'} at {(l.annualRateBps / 100).toFixed(2)}% {l.interestMethod === 'FLAT' ? 'flat' : 'reducing balance'}
        {l.disbursementDate ? `, disbursed ${l.disbursementDate.slice(0, 10)}` : ''}.
      </PageTitle>

      <div className="grid grid-cols-1 gap-5 2xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel className="min-w-0">
          <Tabs defaultValue="schedule">
            <TabsList>
              <TabsTrigger value="schedule">Schedule</TabsTrigger>
              <TabsTrigger value="repayments">Repayments</TabsTrigger>
              <TabsTrigger value="charges">Interest and penalties</TabsTrigger>
              {can.viewLedger(user?.role) ? <TabsTrigger value="journal">Journal</TabsTrigger> : null}
            </TabsList>
            <TabsContent value="schedule">
              {schedule.isLoading ? <Loading /> : schedule.isError ? <ErrorState error={schedule.error} /> : schedule.data ? (
                <>
                  {schedule.data.preview ? <p className="border-b border-rule bg-ledger-soft px-4 py-2 text-[13px] text-ledger">Projected schedule if disbursed today. It is fixed when the loan is disbursed.</p> : null}
                  <ScheduleTable rows={schedule.data.installments} preview={schedule.data.preview} />
                  <div className="flex flex-wrap justify-end gap-6 px-4 py-3 text-[13px]">
                    <span>Principal <Money paise={schedule.data.totals.principalPaise} className="font-medium" /></span>
                    <span>Interest <Money paise={schedule.data.totals.interestPaise} className="font-medium" /></span>
                    <span>Total <Money paise={schedule.data.totals.totalPaise} className="font-semibold" /></span>
                  </div>
                </>
              ) : null}
            </TabsContent>
            <TabsContent value="repayments"><LoanRepayments loanId={id} /></TabsContent>
            <TabsContent value="charges"><LoanCharges loanId={id} /></TabsContent>
            {can.viewLedger(user?.role) ? <TabsContent value="journal"><LoanJournal loanId={id} /></TabsContent> : null}
          </Tabs>
        </Panel>
        <div className="order-first grid content-start gap-5 lg:grid-cols-2 2xl:order-none 2xl:grid-cols-1">
          <Panel>
            <PanelHeader title="Balance" />
            <div className="p-5">
              {balance.isLoading ? <Loading /> : balance.isError ? <ErrorState error={balance.error} /> : balance.data ? <BalanceBreakdown balance={balance.data} /> : null}
              {balance.data && balance.data.overdueInstallments > 0 ? (
                <p className="mt-3 rounded-md bg-debit-soft px-3 py-2 text-[13px] text-debit">{balance.data.overdueInstallments} instalment(s) overdue, {formatPaise(balance.data.overdueContractualPaise)} contractual.</p>
              ) : null}
            </div>
          </Panel>
          <Panel>
            <PanelHeader title="Contract terms" description="Copied from the product when the loan was created" />
            <dl className="grid gap-1.5 p-5 text-[13px]">
              {[
                ['Product', l.product?.name ?? '—'],
                ['Interest', `${(l.annualRateBps / 100).toFixed(2)}% p.a. ${l.interestMethod === 'FLAT' ? 'flat' : 'reducing balance'}`],
                ['Overdue interest', `${(l.overdueInterestRateBps / 100).toFixed(2)}% p.a. on unpaid principal`],
                ['Penalty', `${(l.penaltyRateBps / 100).toFixed(2)}% p.a. after ${l.graceDays} grace days`],
                ['Created', formatDate(l.createdAt)],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3"><dt className="text-ink-soft">{k}</dt><dd className="text-right">{v}</dd></div>
              ))}
            </dl>
          </Panel>
        </div>
      </div>
    </>
  );
}

function DisburseButton({ loanId }: { loanId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const m = useMutation({
    mutationFn: () => api(`/loans/${loanId}/disburse`, { method: 'POST', body: date ? { disbursementDate: date } : {} }),
    onSuccess: () => { qc.invalidateQueries(); setOpen(false); },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button>Disburse</Button></DialogTrigger>
      <DialogContent title="Disburse loan" description="Posts Dr principal receivable / Cr cash and fixes the repayment schedule. A loan can be disbursed once.">
        <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <Field label="Disbursement date" htmlFor="ddate" hint="Leave empty for today. Back-dating is limited to 400 days; future dates are refused.">
            <Input id="ddate" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          {m.error ? <p role="alert" className="text-[13px] text-debit">{m.error instanceof ApiError ? m.error.message : 'Disbursement failed.'}</p> : null}
          <Button type="submit" disabled={m.isPending}>{m.isPending ? 'Disbursing…' : 'Disburse loan'}</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Allocation of one repayment, one line per instalment, in the order the API allocated it. */
function Allocation({ parts }: { parts: NonNullable<Repayment['allocations']> }) {
  const bySeq = new Map<number, string[]>();
  for (const a of parts) bySeq.set(a.installment.seq, [...(bySeq.get(a.installment.seq) ?? []), `${a.component.toLowerCase().replace('_', ' ')} ${formatPaise(a.amountPaise)}`]);
  return (
    <ul className="grid gap-0.5">
      {[...bySeq].map(([seq, items]) => <li key={seq} className="whitespace-nowrap"><span className="text-ink-faint">#{seq}</span> {items.join(', ')}</li>)}
    </ul>
  );
}

function LoanRepayments({ loanId }: { loanId: string }) {
  const user = useUser();
  const [page, setPage] = useState(1);
  const [reversing, setReversing] = useState<Repayment | null>(null);
  const q = useQuery({ queryKey: ['repayments', 'loan', loanId, page], queryFn: () => api<Page<Repayment>>(`/loans/${loanId}/repayments?page=${page}&pageSize=25`) });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data?.data.length) return <Empty title="No repayments posted yet" />;
  return (
    <>
      <Table>
        <thead><tr><Th>Received</Th><Th>Paid at</Th><Th>Event</Th><Th>Allocation</Th><Th className="text-right">Amount</Th><Th /></tr></thead>
        <tbody>
          {q.data.data.map((r) => (
            <tr key={r.id} className={r.reversal ? 'text-ink-faint' : undefined}>
              <Td className="whitespace-nowrap">{formatDateTime(r.receivedAt)}</Td>
              <Td className="whitespace-nowrap">{formatDateTime(r.occurredAt)} {r.outOfOrder ? <Badge tone="amber">Out of order</Badge> : null}</Td>
              <Td className="max-w-[160px] truncate">{r.externalEventId}</Td>
              <Td className="text-[12px] leading-snug"><Allocation parts={r.allocations ?? []} /></Td>
              <Num className={r.reversal ? 'line-through' : 'font-medium'}>{formatPaise(r.amountPaise)}</Num>
              <Td className="whitespace-nowrap text-right">
                {r.reversal ? (
                  <Badge tone="red" title={r.reversal.reason}>Reversed</Badge>
                ) : can.reverse(user?.role) ? (
                  <Button size="sm" variant="ghost" onClick={() => setReversing(r)}>Reverse</Button>
                ) : null}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Pager page={page} pageSize={25} total={q.data.total} onPage={setPage} />
      <Dialog open={!!reversing} onOpenChange={(o) => !o && setReversing(null)}>
        {reversing ? <DialogContent title="Reverse repayment"><ReverseForm repayment={reversing} onDone={() => setReversing(null)} /></DialogContent> : null}
      </Dialog>
    </>
  );
}

interface AccrualRow { id: string; chargeType: string; periodStart: string; periodEnd: string; days: number; basePaise: string; rateBps: number; amountPaise: string; installment: { seq: number } }

function LoanCharges({ loanId }: { loanId: string }) {
  const [page, setPage] = useState(1);
  const q = useQuery({ queryKey: ['accruals', loanId, page], queryFn: () => api<Page<AccrualRow>>(`/loans/${loanId}/accruals?page=${page}&pageSize=50`) });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} />;
  if (!q.data?.data.length) return <Empty title="No interest or penalties recognised yet">Contractual interest is recognised on the due date or on collection; overdue interest and penalties are added by the daily accrual job.</Empty>;
  const label: Record<string, string> = { CONTRACTUAL_INTEREST: 'Contractual interest', OVERDUE_INTEREST: 'Overdue interest', PENALTY: 'Penalty' };
  return (
    <>
      <Table>
        <thead><tr><Th>Charge</Th><Th>Instalment</Th><Th>Period</Th><Th className="text-right">Days</Th><Th className="text-right">Base</Th><Th className="text-right">Rate</Th><Th className="text-right">Amount</Th></tr></thead>
        <tbody>
          {q.data.data.map((a) => (
            <tr key={a.id}>
              <Td>{label[a.chargeType] ?? a.chargeType}</Td>
              <Td>#{a.installment.seq}</Td>
              <Td className="whitespace-nowrap">{a.periodStart.slice(0, 10)}{a.periodEnd !== a.periodStart ? ` to ${a.periodEnd.slice(0, 10)}` : ''}</Td>
              <Num>{a.days}</Num>
              <Num>{formatPaise(a.basePaise)}</Num>
              <Num>{(a.rateBps / 100).toFixed(2)}%</Num>
              <Num className="font-medium">{formatPaise(a.amountPaise)}</Num>
            </tr>
          ))}
        </tbody>
      </Table>
      <Pager page={page} pageSize={50} total={q.data.total} onPage={setPage} />
    </>
  );
}

function LoanJournal({ loanId }: { loanId: string }) {
  const [page, setPage] = useState(1);
  const q = useQuery({ queryKey: ['journal', 'loan', loanId, page], queryFn: () => api<Page<Journal>>(`/ledger/transactions?loanId=${loanId}&page=${page}&pageSize=10`) });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} />;
  if (!q.data?.data.length) return <Empty title="No journals for this loan yet" />;
  return (
    <>
      <ol className="grid grid-cols-1 gap-4 p-4">
        {q.data.data.map((j) => (
          <li key={j.id} className="grid min-w-0 grid-cols-1 gap-2">
            <div className="flex min-w-0 items-center gap-2 text-[13px]">
              <JournalTypeBadge type={j.type} />
              <span className="shrink-0 text-ink-soft">Value date {j.valueDate.slice(0, 10)}</span>
              <span className="min-w-0 flex-1 truncate text-ink-faint" title={j.description}>{j.description}</span>
            </div>
            <TAccount entries={j.entries} compact />
          </li>
        ))}
      </ol>
      <Pager page={page} pageSize={10} total={q.data.total} onPage={setPage} />
    </>
  );
}
