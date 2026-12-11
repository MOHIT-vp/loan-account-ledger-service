import { randomUUID } from 'node:crypto';
import { auth, createActiveLoan, createLoan, createTestApp, ledgerIntegrity, loanAccountBalance, repay, TestCtx } from './helpers';

// MONTHLY_EMI, INR 1,00,000 @ 18%, 12 months, disbursed 2026-06-01:
// instalment 1 = interest 1,500.00 + principal 7,668.00; total scheduled = 11,001,599 paise.
const TOTAL_SCHEDULED = 11_001_599n;

describe('Repayments: idempotency, validation, allocation, settlement', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  it('an identical retry (e.g. after a timeout) posts exactly once and replays the original response', async () => {
    const loan = await createActiveLoan(ctx);
    const key = `retry-${randomUUID()}`;
    const body = { amountPaise: '916800', eventId: `evt-${randomUUID()}`, occurredAt: '2026-06-29T05:00:00.000Z' };
    const first = await repay(ctx, loan.id, body, key);
    const second = await repay(ctx, loan.id, body, key);
    const third = await repay(ctx, loan.id, { ...body, amountPaise: 916800 }, key); // same value as JSON integer
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    for (const r of [second, third]) {
      expect(r.status).toBe(201);
      expect(r.headers['idempotent-replayed']).toBe('true');
      expect(r.body).toEqual(first.body);
    }
    expect(first.body.allocations).toEqual([
      { installmentSeq: 1, component: 'INTEREST', amountPaise: '150000' },
      { installmentSeq: 1, component: 'PRINCIPAL', amountPaise: '766800' },
    ]);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(1);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REPAYMENT' } })).toBe(1);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 916_800n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(10_000_000n - 766_800n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_RECEIVABLE')).toBe(0n); // recognised then collected
    const events = await ctx.db.repaymentEvent.groupBy({ by: ['outcome'], where: { loanId: loan.id }, _count: true });
    expect(Object.fromEntries(events.map((e) => [e.outcome, e._count]))).toEqual({ POSTED: 1, IDEMPOTENT_REPLAY: 2 });
  });

  it('10 concurrent requests with the same key post once; all receive the same result', async () => {
    const loan = await createActiveLoan(ctx);
    const key = `conc-${randomUUID()}`;
    const body = { amountPaise: '300000', eventId: `evt-${randomUUID()}`, occurredAt: '2026-06-29T05:00:00.000Z' };
    const results = await Promise.all(Array.from({ length: 10 }, () => repay(ctx, loan.id, body, key)));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(9);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(1);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REPAYMENT' } })).toBe(1);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 300_000n);
  });

  it('same key with a different payload -> 409 and nothing posted', async () => {
    const loan = await createActiveLoan(ctx);
    const key = `reuse-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    expect((await repay(ctx, loan.id, { amountPaise: '100000', eventId }, key)).status).toBe(201);
    const conflict = await repay(ctx, loan.id, { amountPaise: '100001', eventId }, key);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const otherLoan = await createActiveLoan(ctx);
    const conflict2 = await repay(ctx, otherLoan.id, { amountPaise: '100000', eventId }, key);
    expect(conflict2.status).toBe(409);
    expect(await ctx.db.repayment.count({ where: { loanId: { in: [loan.id, otherLoan.id] } } })).toBe(1);
  });

  it('same eventId under a different Idempotency-Key is detected as a duplicate (posted once)', async () => {
    const loan = await createActiveLoan(ctx);
    const body = { amountPaise: '200000', eventId: `evt-${randomUUID()}`, occurredAt: '2026-06-28T05:00:00.000Z' };
    const a = await repay(ctx, loan.id, body, `k1-${randomUUID()}`);
    const b = await repay(ctx, loan.id, body, `k2-${randomUUID()}`);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.headers['x-delivery-outcome']).toBe('DUPLICATE_EVENT');
    expect(b.body.id).toBe(a.body.id);
    // concurrent variant: 6 different keys, same new event
    const body2 = { ...body, eventId: `evt-${randomUUID()}` };
    const many = await Promise.all(Array.from({ length: 6 }, () => repay(ctx, loan.id, body2, `kk-${randomUUID()}`)));
    expect(many.every((r) => r.status === 201)).toBe(true);
    expect(new Set(many.map((r) => r.body.id)).size).toBe(1);
    // same eventId with a different amount -> conflict
    const c = await repay(ctx, loan.id, { ...body, amountPaise: '200001' }, `k3-${randomUUID()}`);
    expect(c.status).toBe(409);
    expect(c.body.code).toBe('EVENT_ID_CONFLICT');
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(2);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 400_000n);
  });

  it('rejects invalid input: missing key, negative/zero/fractional amounts, bad timestamps', async () => {
    const loan = await createActiveLoan(ctx);
    const noKey = await ctx.http().post(`/api/v1/loans/${loan.id}/repayments`).set(auth(ctx.tokens.officer)).send({ amountPaise: '100', eventId: 'evt-nokey-1', occurredAt: '2026-06-29T05:00:00Z' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    for (const amountPaise of ['-100', '0', 0, -5, '10.5', 10.5, 'abc', '1e5', '10000000000000000']) {
      const r = await repay(ctx, loan.id, { amountPaise });
      expect({ amountPaise, status: r.status }).toEqual({ amountPaise, status: 400 });
    }
    expect((await repay(ctx, loan.id, { amountPaise: '100', occurredAt: 'yesterday' })).status).toBe(400);
    expect((await repay(ctx, loan.id, { amountPaise: '100', occurredAt: '2027-01-01T00:00:00Z' })).body.code).toBe('OCCURRED_AT_IN_FUTURE');
    expect((await repay(ctx, loan.id, { amountPaise: '100', occurredAt: '2026-05-01T00:00:00Z' })).body.code).toBe('OCCURRED_BEFORE_DISBURSEMENT');
    const notActive = await createLoan(ctx);
    expect((await repay(ctx, notActive.id, { amountPaise: '100' })).body.code).toBe('LOAN_NOT_ACTIVE');
    expect((await repay(ctx, randomUUID(), { amountPaise: '100' })).status).toBe(404);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(0);
  });

  it('partial repayments allocate oldest-first, interest before principal', async () => {
    const loan = await createActiveLoan(ctx);
    const r1 = await repay(ctx, loan.id, { amountPaise: '100000' }); // part of inst-1 interest
    const r2 = await repay(ctx, loan.id, { amountPaise: '100000' }); // rest of interest + some principal
    expect(r1.body.allocations).toEqual([{ installmentSeq: 1, component: 'INTEREST', amountPaise: '100000' }]);
    expect(r2.body.allocations).toEqual([
      { installmentSeq: 1, component: 'INTEREST', amountPaise: '50000' },
      { installmentSeq: 1, component: 'PRINCIPAL', amountPaise: '50000' },
    ]);
    expect(r2.body.balancesAfter.principalOutstandingPaise).toBe('9950000');
    const sched = (await ctx.http().get(`/api/v1/loans/${loan.id}/schedule`).set(auth(ctx.tokens.officer))).body;
    expect(sched.installments[0]).toMatchObject({ paidInterestPaise: '150000', paidPrincipalPaise: '50000', outstandingPaise: '716800' });
    const hist = await ctx.http().get(`/api/v1/loans/${loan.id}/repayments`).set(auth(ctx.tokens.auditor));
    expect(hist.body.total).toBe(2);
  });

  it('full settlement closes the loan; overpayment and later repayments are rejected', async () => {
    const loan = await createActiveLoan(ctx);
    const over = await repay(ctx, loan.id, { amountPaise: (TOTAL_SCHEDULED + 1n).toString() });
    expect(over.status).toBe(422);
    expect(over.body.code).toBe('OVERPAYMENT');
    expect(over.body.details.totalOutstandingPaise).toBe(TOTAL_SCHEDULED.toString());
    const bal = (await ctx.http().get(`/api/v1/loans/${loan.id}/balance`).set(auth(ctx.tokens.officer))).body;
    expect(bal.payoffAmountPaise).toBe(TOTAL_SCHEDULED.toString());
    const settle = await repay(ctx, loan.id, { amountPaise: bal.payoffAmountPaise });
    expect(settle.status).toBe(201);
    expect(settle.body.loanStatus).toBe('CLOSED');
    expect(settle.body.balancesAfter).toEqual({ principalOutstandingPaise: '0', interestReceivablePaise: '0', penaltyReceivablePaise: '0' });
    const row = await ctx.db.loan.findUniqueOrThrow({ where: { id: loan.id } });
    expect(row.status).toBe('CLOSED');
    expect(row.closedAt).not.toBeNull();
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME')).toBe(-(TOTAL_SCHEDULED - 10_000_000n));
    const after = await repay(ctx, loan.id, { amountPaise: '100' });
    expect(after.body.code).toBe('LOAN_NOT_ACTIVE');
    expect(await ctx.db.auditLog.count({ where: { entityId: loan.id, action: 'LOAN_CLOSED' } })).toBe(1);
  });

  it('flags out-of-order events (event time earlier than the latest posted event) and still posts them', async () => {
    const loan = await createActiveLoan(ctx);
    const a = await repay(ctx, loan.id, { amountPaise: '10000', occurredAt: '2026-06-20T05:00:00.000Z' });
    const b = await repay(ctx, loan.id, { amountPaise: '10000', occurredAt: '2026-06-25T05:00:00.000Z' });
    const late = await repay(ctx, loan.id, { amountPaise: '10000', occurredAt: '2026-06-10T05:00:00.000Z' });
    const dupOfLate = await repay(ctx, loan.id, { amountPaise: '10000', occurredAt: '2026-06-10T05:00:00.000Z', eventId: late.body.eventId }, late.body.idempotencyKey);
    expect([a.body.outOfOrder, b.body.outOfOrder, late.body.outOfOrder]).toEqual([false, false, true]);
    expect(late.status).toBe(201);
    expect(late.body.valueDate).toBe('2026-06-10'); // original event time retained
    expect(dupOfLate.headers['idempotent-replayed']).toBe('true');
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id, outOfOrder: true } })).toBe(1);
    expect(await ctx.db.repaymentEvent.count({ where: { loanId: loan.id, outOfOrder: true } })).toBe(1);
    const late2 = await repay(ctx, loan.id, { amountPaise: '10000', occurredAt: '2026-06-25T05:00:00.000Z' }); // equal time: not out of order
    expect(late2.body.outOfOrder).toBe(false);
  });

  it('rolls back the whole operation on an injected failure, and a retry with the same key then succeeds once', async () => {
    const loan = await createActiveLoan(ctx);
    const fn = `fail_audit_${loan.id.replace(/-/g, '')}`;
    await ctx.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN
      IF NEW.action = 'REPAYMENT_POSTED' AND NEW.after->>'loanId' = '${loan.id}' THEN RAISE EXCEPTION 'INJECTED_FAILURE'; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql`);
    await ctx.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    const key = `inject-${randomUUID()}`;
    const body = { amountPaise: '916800', eventId: `evt-${randomUUID()}` };
    try {
      const failed = await repay(ctx, loan.id, body, key);
      expect(failed.status).toBe(500);
      expect(failed.body.code).toBe('INTERNAL_ERROR');
      expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(0);
      expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id } })).toBe(1); // disbursement only
      expect(await ctx.db.accrualRecord.count({ where: { loanId: loan.id } })).toBe(0); // interest recognition rolled back
      expect(await ctx.db.idempotencyRecord.count({ where: { key } })).toBe(0);
      expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n);
      expect(await ctx.db.repaymentEvent.count({ where: { idempotencyKey: key, outcome: 'REJECTED', httpStatus: 500 } })).toBe(1);
    } finally {
      await ctx.db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON audit_logs`);
      await ctx.db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
    const retry = await repay(ctx, loan.id, body, key);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    const retry2 = await repay(ctx, loan.id, body, key);
    expect(retry2.headers['idempotent-replayed']).toBe('true');
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(1);
    expect((await ledgerIntegrity(ctx.db, loan.id)).unbalanced).toBe(0n);
  });
});
