'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { useUser } from '@/components/app/session';
import { Money } from '@/components/domain/money';
import { LoanStatusBadge } from '@/components/domain/status';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { useDebounced } from '@/hooks/use-debounced';
import { api, qs, type Page } from '@/lib/api';
import { can, type Loan } from '@/lib/types';

export default function LoansPage() {
  const user = useUser();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const term = useDebounced(search.trim());
  const q = useQuery({
    queryKey: ['loans', term, status, page],
    queryFn: () => api<Page<Loan>>(`/loans${qs({ search: term, status, page, pageSize: 25 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle title="Loans" actions={can.createLoan(user?.role) ? <Button asChild><Link href="/loans/new">New loan</Link></Button> : null}>
        Every loan with its contract terms frozen at creation.
      </PageTitle>
      <Panel>
        <div className="flex flex-wrap gap-2 border-b border-rule p-3">
          <label className="relative block w-full max-w-sm">
            <span className="sr-only">Search loans</span>
            <Search className="absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
            <Input className="pl-8" placeholder="Loan number or borrower name" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
          </label>
          <label className="w-48">
            <span className="sr-only">Status</span>
            <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
              <option value="">All statuses</option>
              <option value="CREATED">Awaiting disbursement</option>
              <option value="ACTIVE">Active</option>
              <option value="CLOSED">Closed</option>
            </Select>
          </label>
        </div>
        {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !q.data?.data.length ? <Empty title="No loans match these filters" /> : (
          <>
            <Table>
              <thead><tr><Th>Loan</Th><Th>Borrower</Th><Th className="hidden md:table-cell">Product</Th><Th className="hidden sm:table-cell">Term</Th><Th>Status</Th><Th className="text-right">Principal</Th></tr></thead>
              <tbody>
                {q.data.data.map((l) => (
                  <tr key={l.id} className="hover:bg-paper/60">
                    <Td><Link href={`/loans/${l.id}`} className="whitespace-nowrap font-medium text-ledger hover:underline">{l.loanNumber}</Link></Td>
                    <Td>{l.borrower?.fullName}</Td>
                    <Td className="hidden text-ink-soft md:table-cell">{l.product?.name}</Td>
                    <Td className="hidden text-ink-soft sm:table-cell">{l.termCount} {l.frequency === 'WEEKLY' ? 'weeks' : 'months'}, {(l.annualRateBps / 100).toFixed(2)}%</Td>
                    <Td><LoanStatusBadge status={l.status} /></Td>
                    <Num><Money paise={l.principalPaise} /></Num>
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
