import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditActionBadge, InstallmentStatusBadge, JournalTypeBadge, LoanStatusBadge } from '@/components/domain/status';
import { ReverseForm } from '@/components/domain/reverse-form';
import { useDebounced } from '@/hooks/use-debounced';
import { formatDate, formatDateTime } from '@/lib/format';
import { can, type Repayment, type Role } from '@/lib/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('permission helpers mirror the API role matrix', () => {
  const roles: Role[] = ['LOAN_OFFICER', 'MANAGER', 'AUDITOR'];
  const matrix: Record<keyof typeof can, Role[]> = {
    createBorrower: ['LOAN_OFFICER', 'MANAGER'],
    createLoan: ['LOAN_OFFICER', 'MANAGER'],
    disburse: ['MANAGER'],
    postRepayment: ['LOAN_OFFICER', 'MANAGER'],
    reverse: ['MANAGER'],
    runAccruals: ['MANAGER'],
    viewLedger: ['MANAGER', 'AUDITOR'],
    viewAudit: ['MANAGER', 'AUDITOR'],
  };
  for (const [capability, allowed] of Object.entries(matrix) as [keyof typeof can, Role[]][]) {
    it(capability, () => {
      for (const r of roles) expect(can[capability](r)).toBe(allowed.includes(r));
      expect(can[capability](undefined)).toBe(false);
    });
  }
});

describe('dates are shown in India Standard Time', () => {
  it('converts UTC instants to IST wall-clock time', () => {
    expect(formatDateTime('2026-12-11T09:09:03.000Z')).toMatch(/^11 Dec 2026, 14:39$/);
    // 20:00 UTC is already the next day in India
    expect(formatDate('2026-03-31T20:00:00.000Z')).toBe('01 Apr 2026');
  });
});

describe('status badges', () => {
  it('use plain-language labels', () => {
    render(<>
      <LoanStatusBadge status="CREATED" />
      <LoanStatusBadge status="CLOSED" />
      <InstallmentStatusBadge status="PARTIALLY_PREPAID" />
      <InstallmentStatusBadge status={"WRITTEN_OFF" as never} />
      <JournalTypeBadge type="REVERSAL" />
      <AuditActionBadge action="AUTHORIZATION_DENIED" />
    </>);
    expect(screen.getByText('Awaiting disbursement')).toBeInTheDocument();
    expect(screen.getByText('Closed')).toBeInTheDocument();
    expect(screen.getByText('Part paid')).toBeInTheDocument();
    expect(screen.getByText('WRITTEN_OFF')).toBeInTheDocument(); // unknown values degrade to the raw code instead of crashing
    expect(screen.getByText('Reversal')).toBeInTheDocument();
    expect(screen.getByText('Authorization denied')).toBeInTheDocument();
  });
});

describe('useDebounced', () => {
  it('only publishes the last value after the delay', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v }) => useDebounced(v, 300), { initialProps: { v: 'a' } });
    rerender({ v: 'ab' });
    rerender({ v: 'abc' });
    act(() => vi.advanceTimersByTime(299));
    expect(result.current).toBe('a');
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe('abc');
  });
});

describe('ReverseForm', () => {
  const repayment = { id: 'rep-1', amountPaise: '250050', externalEventId: 'evt-9' } as Repayment;
  const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

  it('requires a reason of at least 10 characters (after trimming) before calling the API', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const user = userEvent.setup();
    wrap(<ReverseForm repayment={repayment} onDone={() => {}} />);
    expect(screen.getByText(/Reversing ₹2,500.50 \(event evt-9\)/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Reason'), '   too short     ');
    await user.click(screen.getByRole('button', { name: 'Reverse repayment' }));
    expect(screen.getByRole('alert')).toHaveTextContent('at least 10 characters');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('posts the trimmed reason through the proxy with the CSRF header and closes on success', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ loanReopened: false }), { status: 201 }));
    const onDone = vi.fn();
    const user = userEvent.setup();
    wrap(<ReverseForm repayment={repayment} onDone={onDone} />);
    await user.type(screen.getByLabelText('Reason'), '  Payment bounced at the bank  ');
    await user.click(screen.getByRole('button', { name: 'Reverse repayment' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/backend/repayments/rep-1/reversal');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['x-ledger-csrf']).toBe('1');
    expect(JSON.parse(String(init?.body))).toEqual({ reason: 'Payment bounced at the bank' });
  });

  it('shows the API refusal and stays open', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ code: 'REPAYMENT_ALREADY_REVERSED', message: 'This repayment has already been reversed' }), { status: 409 }));
    const onDone = vi.fn();
    const user = userEvent.setup();
    wrap(<ReverseForm repayment={repayment} onDone={onDone} />);
    await user.type(screen.getByLabelText('Reason'), 'Payment bounced at the bank');
    await user.click(screen.getByRole('button', { name: 'Reverse repayment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already been reversed');
    expect(onDone).not.toHaveBeenCalled();
  });
});
