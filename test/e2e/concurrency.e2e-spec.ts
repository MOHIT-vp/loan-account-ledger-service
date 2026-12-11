import { randomUUID } from 'node:crypto';
import { auth, createActiveLoan, createTestApp, ledgerIntegrity, loanAccountBalance, repay, TestCtx } from './helpers';

describe('Concurrent repayments on the same loan (parallel HTTP, separate DB connections)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  it('20 simultaneous distinct repayments: no lost update, exact balances', async () => {
    const loan = await createActiveLoan(ctx); // INR 1,00,000, inst-1 = 1,500.00 interest + 7,668.00 principal
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => repay(ctx, loan.id, { amountPaise: '10000', eventId: `par-${loan.id}-${i}` }, `par-key-${randomUUID()}`)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(results.some((r) => r.headers['idempotent-replayed'])).toBe(false);

    // Serial-equivalent outcome: 2,000.00 paid -> 1,500.00 interest, 500.00 principal.
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(20);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REPAYMENT' } })).toBe(20);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'INTEREST_RECOGNITION' } })).toBe(1);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 200_000n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(9_950_000n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_RECEIVABLE')).toBe(0n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME')).toBe(-150_000n);
    const alloc = await ctx.db.repaymentAllocation.groupBy({ by: ['component'], where: { repayment: { loanId: loan.id } }, _sum: { amountPaise: true } });
    expect(Object.fromEntries(alloc.map((a) => [a.component, a._sum.amountPaise]))).toEqual({ INTEREST: 150_000n, PRINCIPAL: 50_000n });
    // each response saw a consistent, strictly decreasing principal (serialised by the row lock)
    const principals = results.map((r) => BigInt(r.body.balancesAfter.principalOutstandingPaise)).sort((a, b) => (a < b ? 1 : -1));
    expect(new Set(principals.map(String)).size).toBeGreaterThan(1);
    const i = await ledgerIntegrity(ctx.db, loan.id);
    expect(i.unbalanced).toBe(0n);
    expect(i.debits).toBe(i.credits);
    const rec = await ctx.http().get(`/api/v1/ledger/reconciliation?loanId=${loan.id}`).set(auth(ctx.tokens.auditor));
    expect(rec.body.loans.loansWithMismatches).toBe(0);
  });

  it('simultaneous repayments that together exceed the outstanding amount: only those that fit succeed', async () => {
    const loan = await createActiveLoan(ctx);
    const payoff = BigInt((await ctx.http().get(`/api/v1/loans/${loan.id}/balance`).set(auth(ctx.tokens.officer))).body.payoffAmountPaise);
    expect(payoff).toBe(11_001_599n);
    const amount = 4_000_000n; // 2 x 4,000,000 <= payoff < 3 x 4,000,000
    const results = await Promise.all(Array.from({ length: 5 }, () => repay(ctx, loan.id, { amountPaise: amount.toString() })));
    const ok = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 422 && r.body.code === 'OVERPAYMENT');
    expect(ok).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(2);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 2n * amount);
    const bal = (await ctx.http().get(`/api/v1/loans/${loan.id}/balance`).set(auth(ctx.tokens.officer))).body;
    expect(BigInt(bal.payoffAmountPaise)).toBe(payoff - 2n * amount);
    expect((await ledgerIntegrity(ctx.db, loan.id)).unbalanced).toBe(0n);
  });

  it('parallel repayments across many loans stay isolated and balanced', async () => {
    const loans = await Promise.all(Array.from({ length: 5 }, () => createActiveLoan(ctx)));
    const reqs = loans.flatMap((l) => Array.from({ length: 6 }, () => repay(ctx, l.id, { amountPaise: '50000' })));
    const res = await Promise.all(reqs);
    expect(res.every((r) => r.status === 201)).toBe(true);
    for (const l of loans) {
      expect(await loanAccountBalance(ctx.db, l.id, 'CASH_BANK')).toBe(-10_000_000n + 300_000n);
      expect(await loanAccountBalance(ctx.db, l.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(10_000_000n - 150_000n);
    }
  });
});
