'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { useUser } from '@/components/app/session';
import { BorrowerForm } from '@/components/domain/borrower-form';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Table, Td, Th } from '@/components/ui/table';
import { useDebounced } from '@/hooks/use-debounced';
import { api, qs, type Page } from '@/lib/api';
import { can, type Borrower } from '@/lib/types';

function Borrowers() {
  const user = useUser();
  const router = useRouter();
  const params = useSearchParams();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(params.get('new') === '1');
  const term = useDebounced(search.trim());
  const q = useQuery({
    queryKey: ['borrowers', term, page],
    queryFn: () => api<Page<Borrower>>(`/borrowers${qs({ search: term, page, pageSize: 25 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle
        title="Borrowers"
        actions={can.createBorrower(user?.role) ? (
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild><Button>Add borrower</Button></DialogTrigger>
            <DialogContent title="Add borrower" description="Synthetic data only; do not enter real personal details.">
              <BorrowerForm onCreated={(b) => { setOpen(false); router.push(`/borrowers/${b.id}`); }} />
            </DialogContent>
          </Dialog>
        ) : null}
      >
        People and groups who hold loans.
      </PageTitle>
      <Panel>
        <div className="border-b border-rule p-3">
          <label className="relative block max-w-sm">
            <span className="sr-only">Search borrowers by name</span>
            <Search className="absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
            <Input className="pl-8" placeholder="Search by name" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
          </label>
        </div>
        {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !q.data?.data.length ? (
          <Empty title={term ? `No borrower matches “${term}”` : 'No borrowers yet'}>{can.createBorrower(user?.role) && !term ? 'Add the first borrower to start a loan.' : null}</Empty>
        ) : (
          <>
            <Table>
              <thead><tr><Th>Name</Th><Th>Code</Th><Th className="hidden sm:table-cell">Mobile</Th><Th className="hidden md:table-cell">City</Th><Th className="hidden md:table-cell">Group</Th></tr></thead>
              <tbody>
                {q.data.data.map((b) => (
                  <tr key={b.id} className="hover:bg-paper/60">
                    <Td><Link href={`/borrowers/${b.id}`} className="font-medium text-ledger hover:underline">{b.fullName}</Link></Td>
                    <Td className="text-ink-soft">{b.borrowerCode}</Td>
                    <Td className="hidden text-ink-soft sm:table-cell">{b.phone}</Td>
                    <Td className="hidden text-ink-soft md:table-cell">{b.city ?? '—'}</Td>
                    <Td className="hidden text-ink-soft md:table-cell">{b.groupName ?? '—'}</Td>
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

export default function BorrowersPage() {
  return <Suspense><Borrowers /></Suspense>;
}
