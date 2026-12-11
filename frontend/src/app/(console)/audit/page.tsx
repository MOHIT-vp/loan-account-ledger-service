'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { AuditActionBadge } from '@/components/domain/status';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Empty, ErrorState, Loading, Pager } from '@/components/ui/states';
import { Table, Td, Th } from '@/components/ui/table';
import { useDebounced } from '@/hooks/use-debounced';
import { api, qs, type Page } from '@/lib/api';
import type { AuditLog } from '@/lib/types';
import { formatDateTime } from '@/lib/format';

const ACTIONS = ['LOGIN_SUCCEEDED', 'LOGIN_FAILED', 'LOGIN_RATE_LIMITED', 'AUTHENTICATION_DENIED', 'AUTHORIZATION_DENIED', 'BORROWER_CREATED', 'LOAN_CREATED', 'LOAN_DISBURSED', 'REPAYMENT_POSTED', 'REPAYMENT_REVERSED', 'LOAN_CLOSED', 'LOAN_REOPENED', 'CHARGES_ACCRUED'];

export default function AuditPage() {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const [role, setRole] = useState('');
  const [entityId, setEntityId] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const ent = useDebounced(entityId.trim());
  const q = useQuery({
    queryKey: ['audit', action, role, ent, page],
    queryFn: () => api<Page<AuditLog>>(`/audit-logs${qs({ action, actorRole: role, entityId: ent, page, pageSize: 30 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <PageTitle title="Audit trail">Append-only record of who did what and when, including refused requests. Rows cannot be edited or deleted, even directly in the database.</PageTitle>
      <Panel>
        <div className="flex flex-wrap gap-2 border-b border-rule p-3">
          <label className="w-56"><span className="sr-only">Action</span>
            <Select value={action} onChange={(e) => { setAction(e.target.value); setPage(1); }}>
              <option value="">All actions</option>
              {ACTIONS.map((a) => <option key={a} value={a}>{a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, ' ')}</option>)}
            </Select>
          </label>
          <label className="w-44"><span className="sr-only">Actor role</span>
            <Select value={role} onChange={(e) => { setRole(e.target.value); setPage(1); }}>
              <option value="">Any actor</option><option value="LOAN_OFFICER">Loan officer</option><option value="MANAGER">Manager</option><option value="AUDITOR">Auditor</option><option value="SYSTEM">System</option><option value="ANONYMOUS">Anonymous</option>
            </Select>
          </label>
          <label className="w-full max-w-xs"><span className="sr-only">Entity id</span><Input placeholder="Exact entity id" value={entityId} onChange={(e) => { setEntityId(e.target.value); setPage(1); }} /></label>
        </div>
        {q.isLoading ? <Loading /> : q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !q.data?.data.length ? <Empty title="No audit events match these filters" /> : (
          <>
            <Table>
              <thead><tr><Th>When</Th><Th>Action</Th><Th>Actor</Th><Th>Entity</Th><Th className="hidden lg:table-cell">Request</Th><Th /></tr></thead>
              <tbody>
                {q.data.data.map((a) => (
                  <Fragment key={a.id}>
                    <tr>
                      <Td className="whitespace-nowrap">{formatDateTime(a.createdAt)}</Td>
                      <Td><AuditActionBadge action={a.action} /></Td>
                      <Td className="text-ink-soft">{a.actorRole}</Td>
                      <Td className="max-w-[260px] truncate text-ink-soft">{a.entityType} {a.entityId}</Td>
                      <Td className="hidden max-w-[160px] truncate text-[12px] text-ink-faint lg:table-cell">{a.requestId ?? '—'}</Td>
                      <Td className="text-right"><Button variant="ghost" size="sm" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>{open === a.id ? 'Hide' : 'Details'}</Button></Td>
                    </tr>
                    {open === a.id ? (
                      <tr><Td colSpan={6} className="bg-paper">
                        <div className="grid gap-3 md:grid-cols-2">
                          {(['before', 'after'] as const).map((k) => (
                            <div key={k}><p className="mb-1 text-[12px] font-medium text-ink-soft">{k === 'before' ? 'Before' : 'After'}</p>
                              <pre className="max-h-64 overflow-auto rounded border border-rule bg-sheet p-2 text-[12px] leading-relaxed">{a[k] ? JSON.stringify(a[k], null, 2) : '—'}</pre></div>
                          ))}
                        </div>
                      </Td></tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </Table>
            <Pager page={page} pageSize={30} total={q.data.total} onPage={setPage} />
          </>
        )}
      </Panel>
    </>
  );
}
