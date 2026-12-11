import { AlertTriangle, Inbox } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { Button } from './button';

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="grid gap-2 p-5">
      <span className="sr-only">{label}…</span>
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-4 animate-pulse rounded bg-rule/70" style={{ width: `${90 - i * 18}%` }} />
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
      <Inbox className="size-6 text-ink-faint" aria-hidden />
      <p className="text-sm font-medium">{title}</p>
      {children ? <div className="text-[13px] text-ink-soft">{children}</div> : null}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const e = error instanceof ApiError ? error : null;
  const forbidden = e?.status === 403;
  return (
    <div role="alert" className="flex flex-col items-start gap-2 p-5">
      <p className="flex items-center gap-2 text-sm font-medium text-debit">
        <AlertTriangle className="size-4" aria-hidden />
        {forbidden ? 'Your role cannot view this.' : (e?.message ?? 'Something went wrong loading this data.')}
      </p>
      {e ? <p className="text-[12px] text-ink-faint">Code {e.code}{e.requestId ? `, request ${e.requestId}` : ''}</p> : null}
      {retry && !forbidden ? <Button variant="outline" size="sm" onClick={retry}>Try again</Button> : null}
    </div>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <nav aria-label="Pagination" className="flex items-center justify-between gap-3 px-4 py-3 text-[13px] text-ink-soft">
      <span>{total === 0 ? 'No rows' : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total.toLocaleString('en-IN')}`}</span>
      <span className="flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
        <span>Page {page} of {pages}</span>
        <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</Button>
      </span>
    </nav>
  );
}
