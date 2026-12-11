'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { Select } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { api, qs } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import type { Overdue } from '@/lib/types';
import { cn } from '@/lib/utils';

export default function OverduePage() {
  const [page, setPage] = useState(1);
  const [min, setMin] = useState('');
  const q = useQuery({
    queryKey: ['overdue', min, page],
    queryFn: () => api<{ asOf: string; total: number; data: Overdue[] }>(`/reports/overdue-installments${qs({ minDaysPastDue: min, page, pageSize: 25 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle title="Overdue instalments">
        Instalments of active loans whose due date has passed without the scheduled principal and interest being paid{q.data ? `, as of ${q.data.asOf}` : ''}. Most days past due first.
      </PageTitle>
      <Panel>
        <div className="flex flex-wrap items-center gap-2 border-b border-rule p-3">
          <label className="flex items-center gap-2 text-[13px] text-ink-soft">Show
            <Select className="w-44" value={min} onChange={(e) => { setMin(e.target.value); setPage(1); }}>
              <option value="">All overdue</option><option value="31">31+ days past due</option><option value="61">61+ days past due</option><option value="91">91+ days past due</option>
            </Select>
          </label>
        </div>
        {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !q.data?.data.length ? <Empty title="Nothing overdue">Every active loan is up to date for this filter.</Empty> : (
          <>
            <Table>
              <thead><tr><Th>Loan</Th><Th>Borrower</Th><Th>Instalment</Th><Th className="text-right">Days past due</Th><Th className="text-right">Principal</Th><Th className="text-right">Interest</Th><Th className="text-right">Overdue interest</Th><Th className="text-right">Penalty</Th><Th className="text-right">Total</Th></tr></thead>
              <tbody>
                {q.data.data.map((o) => (
                  <tr key={o.installmentId}>
                    <Td><Link className="whitespace-nowrap text-ledger hover:underline" href={`/loans/${o.loanId}`}>{o.loanNumber}</Link></Td>
                    <Td>{o.borrowerName}</Td>
                    <Td className="whitespace-nowrap text-ink-soft">#{o.seq}, due {o.dueDate}</Td>
                    <Num className={cn('font-medium', o.daysPastDue > 90 ? 'text-debit' : o.daysPastDue > 30 ? 'text-late' : '')}>{o.daysPastDue}</Num>
                    <Num>{formatPaise(o.unpaidPrincipalPaise)}</Num>
                    <Num>{formatPaise(o.unpaidInterestPaise)}</Num>
                    <Num className="text-ink-soft">{formatPaise(o.overdueInterestOutstandingPaise)}</Num>
                    <Num className="text-ink-soft">{formatPaise(o.penaltyOutstandingPaise)}</Num>
                    <Num className="font-medium">{formatPaise(o.totalOverduePaise)}</Num>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager page={page} pageSize={25} total={q.data.total} onPage={setPage} />
          </>
        )}
      </Panel>
    </>
  );
}
