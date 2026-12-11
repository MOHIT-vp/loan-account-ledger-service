'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { Badge } from '@/components/ui/badge';
import { Input, Select } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { useDebounced } from '@/hooks/use-debounced';
import { api, qs, type Page } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import type { Repayment } from '@/lib/types';
import { formatDateTime } from '@/lib/format';

export default function RepaymentsPage() {
  const [page, setPage] = useState(1);
  const [eventId, setEventId] = useState('');
  const [state, setState] = useState('');
  const [order, setOrder] = useState('');
  const ev = useDebounced(eventId.trim());
  const q = useQuery({
    queryKey: ['repayments', 'all', ev, state, order, page],
    queryFn: () => api<Page<Repayment>>(`/repayments${qs({ eventId: /^[A-Za-z0-9._:-]+$/.test(ev) ? ev : undefined, reversed: state || undefined, outOfOrder: order || undefined, page, pageSize: 25 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle title="Repayments">Every repayment received across loans, newest first. Duplicates and retries never appear twice: they are answered from the original posting.</PageTitle>
      <Panel>
        <div className="flex flex-wrap gap-2 border-b border-rule p-3">
          <label className="w-full max-w-xs"><span className="sr-only">Event id starts with</span><Input placeholder="Event id starts with" value={eventId} onChange={(e) => { setEventId(e.target.value); setPage(1); }} /></label>
          <label className="w-44"><span className="sr-only">Reversal state</span>
            <Select value={state} onChange={(e) => { setState(e.target.value); setPage(1); }}>
              <option value="">Posted and reversed</option><option value="false">Posted only</option><option value="true">Reversed only</option>
            </Select>
          </label>
          <label className="w-44"><span className="sr-only">Arrival order</span>
            <Select value={order} onChange={(e) => { setOrder(e.target.value); setPage(1); }}>
              <option value="">Any arrival order</option><option value="true">Out of order</option><option value="false">In order</option>
            </Select>
          </label>
        </div>
        {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !q.data?.data.length ? <Empty title="No repayments match these filters" /> : (
          <>
            <Table>
              <thead><tr><Th>Received</Th><Th>Loan</Th><Th>Event</Th><Th className="hidden md:table-cell">Paid at</Th><Th>State</Th><Th className="text-right">Amount</Th></tr></thead>
              <tbody>
                {q.data.data.map((r) => (
                  <tr key={r.id}>
                    <Td className="whitespace-nowrap">{formatDateTime(r.receivedAt)}</Td>
                    <Td><Link className="whitespace-nowrap text-ledger hover:underline" href={`/loans/${r.loanId}`}>{r.loan?.loanNumber}</Link></Td>
                    <Td className="max-w-[200px] truncate text-ink-soft">{r.externalEventId}</Td>
                    <Td className="hidden whitespace-nowrap text-ink-soft md:table-cell">{formatDateTime(r.occurredAt)}</Td>
                    <Td className="space-x-1 whitespace-nowrap">
                      {r.reversal ? <Badge tone="red" title={r.reversal.reason}>Reversed</Badge> : <Badge tone="green">Posted</Badge>}
                      {r.outOfOrder ? <Badge tone="amber">Out of order</Badge> : null}
                    </Td>
                    <Num className={r.reversal ? 'text-ink-faint line-through' : 'font-medium'}>{formatPaise(r.amountPaise)}</Num>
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
