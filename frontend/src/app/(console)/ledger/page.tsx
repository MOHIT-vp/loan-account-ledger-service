'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { JournalTypeBadge } from '@/components/domain/status';
import { TAccount } from '@/components/domain/t-account';
import { Input, Select } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { api, qs, type Page } from '@/lib/api';
import type { Journal } from '@/lib/types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function LedgerPage() {
  const [page, setPage] = useState(1);
  const [type, setType] = useState('');
  const [loanId, setLoanId] = useState('');
  const validLoan = UUID.test(loanId.trim()) ? loanId.trim() : undefined;
  const q = useQuery({
    queryKey: ['journal', 'all', type, validLoan, page],
    queryFn: () => api<Page<Journal>>(`/ledger/transactions${qs({ type, loanId: validLoan, page, pageSize: 12 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle title="Journal">Every posted journal, newest first, drawn as debits and credits. Entries are never edited; corrections appear as reversal journals.</PageTitle>
      <Panel className="mb-4">
        <div className="flex flex-wrap gap-2 p-3">
          <label className="w-52"><span className="sr-only">Journal type</span>
            <Select value={type} onChange={(e) => { setType(e.target.value); setPage(1); }}>
              <option value="">All journal types</option>
              <option value="DISBURSEMENT">Disbursements</option><option value="REPAYMENT">Repayments</option>
              <option value="INTEREST_RECOGNITION">Interest recognised</option><option value="ACCRUAL">Accruals</option><option value="REVERSAL">Reversals</option>
            </Select>
          </label>
          <label className="w-full max-w-sm"><span className="sr-only">Loan id</span>
            <Input placeholder="Filter by loan id (UUID)" value={loanId} onChange={(e) => { setLoanId(e.target.value); setPage(1); }} aria-invalid={!!loanId && !validLoan} />
          </label>
        </div>
      </Panel>
      {q.isLoading ? <Panel><Loading /></Panel> : q.isError ? <Panel><ErrorState error={q.error} retry={() => q.refetch()} /></Panel> : !q.data?.data.length ? <Panel><Empty title="No journals match these filters" /></Panel> : (
        <>
          <ol className="grid gap-4 md:grid-cols-2">
            {q.data.data.map((j) => (
              <li key={j.id}>
                <Panel className="h-full p-4">
                  <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
                    <JournalTypeBadge type={j.type} />
                    <span className="text-ink-soft">{j.valueDate.slice(0, 10)}</span>
                    {j.loanId ? <Link className="text-ledger hover:underline" href={`/loans/${j.loanId}`}>Loan</Link> : <span className="text-ink-faint">No loan</span>}
                  </div>
                  <p className="mb-3 line-clamp-2 text-[13px] text-ink-soft">{j.description}</p>
                  <TAccount entries={j.entries} />
                  {j.reversesTransactionId ? <p className="mt-2 text-[12px] text-debit">Reverses journal {j.reversesTransactionId}</p> : null}
                </Panel>
              </li>
            ))}
          </ol>
          <Panel className="mt-4"><Pager page={page} pageSize={12} total={q.data.total} onPage={setPage} /></Panel>
        </>
      )}
    </>
  );
}
