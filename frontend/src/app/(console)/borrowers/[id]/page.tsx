'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { use } from 'react';
import { PageTitle } from '@/components/app/shell';
import { useUser } from '@/components/app/session';
import { Money } from '@/components/domain/money';
import { LoanStatusBadge } from '@/components/domain/status';
import { Button } from '@/components/ui/button';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { Empty, ErrorState, Loading } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { api, type Page } from '@/lib/api';
import { can, type Borrower, type Loan } from '@/lib/types';
import { formatDate } from '@/lib/format';

export default function BorrowerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const user = useUser();
  const b = useQuery({ queryKey: ['borrower', id], queryFn: () => api<Borrower>(`/borrowers/${id}`) });
  const loans = useQuery({ queryKey: ['loans', 'borrower', id], queryFn: () => api<Page<Loan>>(`/loans?borrowerId=${id}&pageSize=100`) });
  if (b.isLoading) return <Panel><Loading /></Panel>;
  if (b.isError || !b.data) return <Panel><ErrorState error={b.error} retry={() => b.refetch()} /></Panel>;
  return (
    <>
      <PageTitle title={b.data.fullName} actions={can.createLoan(user?.role) ? <Button asChild><Link href={`/loans/new?borrowerId=${id}`}>New loan for this borrower</Link></Button> : null}>
        {b.data.borrowerCode}
      </PageTitle>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
        <Panel>
          <PanelHeader title="Details" />
          <dl className="grid gap-2 p-5 text-sm">
            {[['Mobile', b.data.phone], ['E-mail', b.data.email], ['City', b.data.city], ['Group', b.data.groupName], ['Added', formatDate(b.data.createdAt)]].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3"><dt className="text-ink-soft">{k}</dt><dd className="text-right">{v || '—'}</dd></div>
            ))}
          </dl>
        </Panel>
        <Panel>
          <PanelHeader title="Loans" />
          {loans.isLoading ? <Loading /> : loans.isError ? <ErrorState error={loans.error} /> : !loans.data?.data.length ? <Empty title="No loans yet" /> : (
            <Table>
              <thead><tr><Th>Loan</Th><Th>Product</Th><Th>Status</Th><Th className="text-right">Principal</Th></tr></thead>
              <tbody>
                {loans.data.data.map((l) => (
                  <tr key={l.id}>
                    <Td><Link className="font-medium text-ledger hover:underline" href={`/loans/${l.id}`}>{l.loanNumber}</Link></Td>
                    <Td className="text-ink-soft">{l.product?.name}</Td>
                    <Td><LoanStatusBadge status={l.status} /></Td>
                    <Num><Money paise={l.principalPaise} /></Num>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      </div>
    </>
  );
}
