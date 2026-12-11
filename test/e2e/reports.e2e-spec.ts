import { auth, createActiveLoan, createTestApp, repay, TestCtx } from './helpers';

describe('Reporting endpoints (portfolio summary, overdue monitoring, search)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });
  const get = (path: string, token = ctx.tokens.officer) => ctx.http().get(path).set(auth(token));

  it('portfolio summary agrees with the trial balance and with independent SQL', async () => {
    const loan = await createActiveLoan(ctx, { disbursementDate: '2026-06-01' });
    const paid = await repay(ctx, loan.id, { amountPaise: '123456' });
    await ctx.http().post(`/api/v1/repayments/${paid.body.id}/reversal`).set(auth(ctx.tokens.manager)).send({ reason: 'summary reversal check' });
    await repay(ctx, loan.id, { amountPaise: '50000' });
    const s = (await get('/api/v1/reports/portfolio-summary')).body;
    const tb = (await get('/api/v1/ledger/trial-balance', ctx.tokens.auditor)).body;
    const acct = (code: string) => tb.accounts.find((a: { code: string }) => a.code === code).balancePaise;
    expect(s.receivables.principalPaise).toBe(acct('LOAN_PRINCIPAL_RECEIVABLE'));
    expect(s.receivables.interestPaise).toBe(acct('INTEREST_RECEIVABLE'));
    expect(s.receivables.penaltyPaise).toBe(acct('PENALTY_RECEIVABLE'));
    expect(s.income.contractualInterestPaise).toBe(acct('INTEREST_INCOME'));
    const [sql] = await ctx.db.$queryRaw<{ n: bigint; total: bigint; rev: bigint; loans: bigint; borrowers: bigint }[]>`
      SELECT (SELECT COUNT(*) FROM repayments r WHERE NOT EXISTS (SELECT 1 FROM repayment_reversals x WHERE x.repayment_id = r.id))::bigint n,
             (SELECT COALESCE(SUM(amount_paise),0) FROM repayments r WHERE NOT EXISTS (SELECT 1 FROM repayment_reversals x WHERE x.repayment_id = r.id))::bigint total,
             (SELECT COUNT(*) FROM repayment_reversals)::bigint rev, (SELECT COUNT(*) FROM loans)::bigint loans, (SELECT COUNT(*) FROM borrowers)::bigint borrowers`;
    expect(s.collections).toMatchObject({ repayments: Number(sql.n), totalPaise: sql.total.toString(), reversedRepayments: Number(sql.rev) });
    expect(s.loans.total).toBe(Number(sql.loans));
    expect(s.borrowers).toBe(Number(sql.borrowers));
    expect(s.collections.daily).toHaveLength(30);
    expect(s.collections.daily.reduce((t: bigint, d: { collectedPaise: string }) => t + BigInt(d.collectedPaise), 0n).toString()).toBe(s.collections.last30DaysPaise);
  });

  it('overdue monitoring lists unpaid past-due instalments with days past due, excluding paid ones', async () => {
    const loan = await createActiveLoan(ctx, { termCount: 6, disbursementDate: '2026-01-31' }); // dues 02-28 .. 05-31 are past 2026-06-30
    const before = (await get(`/api/v1/reports/overdue-installments?loanId=${loan.id}`)).body;
    expect(before.data.map((r: { seq: number; daysPastDue: number }) => [r.seq, r.daysPastDue])).toEqual([[1, 122], [2, 91], [3, 61], [4, 30]]);
    const sched = (await get(`/api/v1/loans/${loan.id}/schedule`)).body;
    await repay(ctx, loan.id, { amountPaise: sched.installments[0].totalPaise });
    const after = (await get(`/api/v1/reports/overdue-installments?loanId=${loan.id}`)).body;
    expect(after.data.map((r: { seq: number }) => r.seq)).toEqual([2, 3, 4]);
    expect(after.total).toBe(3);
    const filtered = (await get(`/api/v1/reports/overdue-installments?loanId=${loan.id}&minDaysPastDue=61`)).body;
    expect(filtered.data.map((r: { seq: number }) => r.seq)).toEqual([2, 3]);
    const paged = (await get(`/api/v1/reports/overdue-installments?loanId=${loan.id}&pageSize=1&page=2`)).body;
    expect([paged.total, paged.data[0].seq]).toEqual([3, 3]);
    expect((await get('/api/v1/reports/overdue-installments?minDaysPastDue=0')).status).toBe(400);
    expect((await get("/api/v1/reports/overdue-installments?loanId=x'%20OR%201=1--")).status).toBe(400);
  });

  it('loan search matches loan number prefixes and borrower names; repayment search filters by reversal', async () => {
    const loan = await createActiveLoan(ctx);
    const byNumber = (await get(`/api/v1/loans?search=${encodeURIComponent(loan.loanNumber.toLowerCase())}`)).body;
    expect(byNumber.data.map((l: { id: string }) => l.id)).toContain(loan.id);
    expect(byNumber.data[0].borrower.fullName).toBeDefined();
    const byName = (await get('/api/v1/loans?search=synthetic%20BORROWER&pageSize=200')).body;
    expect(byName.data.map((l: { id: string }) => l.id)).toContain(loan.id);
    const r = await repay(ctx, loan.id, { amountPaise: '20000' });
    await ctx.http().post(`/api/v1/repayments/${r.body.id}/reversal`).set(auth(ctx.tokens.manager)).send({ reason: 'search filter reversal' });
    const reversed = (await get(`/api/v1/repayments?loanId=${loan.id}&reversed=true`)).body;
    expect(reversed.data.map((x: { id: string }) => x.id)).toEqual([r.body.id]);
    expect((await get(`/api/v1/repayments?loanId=${loan.id}&reversed=false`)).body.total).toBe(0);
    expect((await get('/api/v1/repayments?reversed=maybe')).status).toBe(400);
  });
});
