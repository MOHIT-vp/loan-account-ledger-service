import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BalanceBreakdown } from '@/components/domain/balance-breakdown';
import { RepaymentForm } from '@/components/domain/repayment-form';
import { ScheduleTable } from '@/components/domain/schedule-table';
import { TAccount } from '@/components/domain/t-account';
import { ErrorState, Pager } from '@/components/ui/states';
import { ApiError } from '@/lib/api';
import type { Installment } from '@/lib/types';

const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
afterEach(() => vi.restoreAllMocks());

describe('TAccount', () => {
  it('lists debits and credits on their sides and reports balance', () => {
    render(<TAccount entries={[
      { id: '1', direction: 'DEBIT', amountPaise: '500000', memo: null, account: { code: 'CASH_BANK' } },
      { id: '2', direction: 'CREDIT', amountPaise: '41873', memo: null, account: { code: 'INTEREST_RECEIVABLE' } },
      { id: '3', direction: 'CREDIT', amountPaise: '458127', memo: null, account: { code: 'LOAN_PRINCIPAL_RECEIVABLE' } },
    ]} />);
    expect(screen.getByRole('list', { name: 'Debits' })).toHaveTextContent('Cash at bank₹5,000.00');
    expect(screen.getByRole('list', { name: 'Credits' })).toHaveTextContent('Interest receivable₹418.73');
    expect(screen.getByTestId('balance-state')).toHaveTextContent('Balanced');
  });

  it('flags an unbalanced set of entries rather than hiding it', () => {
    render(<TAccount entries={[
      { id: '1', direction: 'DEBIT', amountPaise: '100', memo: null, account: { code: 'CASH_BANK' } },
      { id: '2', direction: 'CREDIT', amountPaise: '99', memo: null, account: { code: 'PENALTY_INCOME' } },
    ]} />);
    expect(screen.getByTestId('balance-state')).toHaveTextContent('Unbalanced');
  });
});

describe('ScheduleTable', () => {
  const row = (seq: number, status: Installment['status'], paid = '0'): Installment => ({
    id: `i${seq}`, seq, dueDate: `2026-0${seq}-28`, principalPaise: '766800', interestPaise: '150000', totalPaise: '916800', paidPrincipalPaise: paid, paidInterestPaise: '0',
    overdueInterestAccruedPaise: '1200', overdueInterestPaidPaise: '0', penaltyAccruedPaise: '300', penaltyPaidPaise: '0', outstandingPaise: '918300', status,
  });
  it('renders amounts, statuses and charges from the API without recomputing', () => {
    render(<ScheduleTable rows={[row(1, 'OVERDUE'), row(2, 'UPCOMING')]} />);
    expect(screen.getAllByText('₹9,168.00')).toHaveLength(2);
    expect(screen.getByText('Overdue')).toBeInTheDocument();
    expect(screen.getAllByText('₹15.00')).toHaveLength(2);
  });
  it('hides payment columns for a projected (not yet disbursed) schedule', () => {
    render(<ScheduleTable rows={[row(1, 'UPCOMING')]} preview />);
    expect(screen.queryByText('Outstanding')).toBeNull();
  });
});

describe('BalanceBreakdown', () => {
  it('shows the payoff and each component as returned by the API', () => {
    render(<BalanceBreakdown balance={{ loanId: 'l', loanNumber: 'LN', status: 'ACTIVE', principalOutstandingPaise: '9950000', interestReceivablePaise: '0', penaltyReceivablePaise: '1234', totalReceivablePaise: '9951234', contractualInterestNotYetRecognisedPaise: '951599', payoffAmountPaise: '10902833', overdueInstallments: 0, overdueContractualPaise: '0', asOf: '2026-06-30' }} />);
    expect(screen.getByTestId('payoff')).toHaveTextContent('₹1,09,028.33');
    expect(screen.getByText('₹12.34')).toBeInTheDocument();
  });
});

describe('RepaymentForm', () => {
  it('validates the amount locally and sends paise, an event id and a stable idempotency key; a retry reuses the key', async () => {
    const calls: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let attempt = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      calls.push({ headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) });
      attempt += 1;
      if (attempt === 1) return new Response(JSON.stringify({ code: 'RETRY_LATER', message: 'Transaction conflict, please retry' }), { status: 503 });
      return new Response(JSON.stringify({ id: 'r1', amountPaise: '250050', outOfOrder: false, loanStatus: 'ACTIVE', allocations: [{ installmentSeq: 1, component: 'INTEREST', amountPaise: '250050' }] }), { status: 201 });
    });
    const user = userEvent.setup();
    wrap(<RepaymentForm loanId="loan-1" payoffPaise="1000000" />);
    await user.type(screen.getByLabelText('Amount (₹)'), '12.345');
    await user.click(screen.getByRole('button', { name: 'Post repayment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('up to two decimals');
    expect(calls).toHaveLength(0);

    await user.clear(screen.getByLabelText('Amount (₹)'));
    await user.type(screen.getByLabelText('Amount (₹)'), '2,500.50');
    await user.click(screen.getByRole('button', { name: 'Post repayment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Transaction conflict');
    await user.click(screen.getByRole('button', { name: 'Retry posting' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Posted ₹2,500.50'));

    expect(calls).toHaveLength(2);
    expect(calls[0].body.amountPaise).toBe('250050');
    expect(calls[0].headers['idempotency-key']).toMatch(/^ui-repay-/);
    expect(calls[1].headers['idempotency-key']).toBe(calls[0].headers['idempotency-key']);
    expect(calls[1].body.eventId).toBe(calls[0].body.eventId);
    expect(calls[0].headers['x-ledger-csrf']).toBe('1');
    expect(calls[0].headers).not.toHaveProperty('authorization');
  });

  it('explains an overpayment using the outstanding amount from the API', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ code: 'OVERPAYMENT', message: 'too much', details: { totalOutstandingPaise: '100000' } }), { status: 422 }));
    const user = userEvent.setup();
    wrap(<RepaymentForm loanId="loan-1" />);
    await user.type(screen.getByLabelText('Amount (₹)'), '5000');
    await user.click(screen.getByRole('button', { name: 'Post repayment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('more than the ₹1,000.00 outstanding');
  });
});

describe('states', () => {
  it('ErrorState shows the code and request id, and hides retry for a 403', () => {
    const retry = vi.fn();
    const { rerender } = render(<ErrorState error={new ApiError(500, 'INTERNAL_ERROR', 'Internal server error', 'req-1')} retry={retry} />);
    expect(screen.getByText(/request req-1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    rerender(<ErrorState error={new ApiError(403, 'FORBIDDEN', 'no')} retry={retry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Your role cannot view this.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('Pager disables the edges and reports the visible range', async () => {
    const onPage = vi.fn();
    render(<Pager page={1} pageSize={25} total={60} onPage={onPage} />);
    expect(screen.getByText('1–25 of 60')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(onPage).toHaveBeenCalledWith(2);
  });
});
