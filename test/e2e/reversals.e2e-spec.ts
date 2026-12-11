import { randomUUID } from 'node:crypto';
import { auth, createActiveLoan, createTestApp, ledgerIntegrity, loanAccountBalance, repay, TestCtx } from './helpers';

const REASON = 'Payment bounced: bank returned the credit';

describe('Repayment reversal (manager-authorised, compensating journal, sub-ledger restored)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  const reverse = (repaymentId: string, reason: string | null = REASON, token = ctx.tokens.manager) =>
    ctx.http().post(`/api/v1/repayments/${repaymentId}/reversal`).set(auth(token)).send(reason === null ? {} : { reason });
  const reconciled = async (loanId: string) => {
    const rec = await ctx.http().get(`/api/v1/ledger/reconciliation?loanId=${loanId}`).set(auth(ctx.tokens.auditor));
    expect(rec.status).toBe(200);
    if (rec.body.loans.loansWithMismatches !== 0) throw new Error(JSON.stringify(rec.body.loans.mismatches));
    return rec.body;
  };
  const balance = async (loanId: string) => (await ctx.http().get(`/api/v1/loans/${loanId}/balance`).set(auth(ctx.tokens.officer))).body;

  it('restores receivables and instalment state with an exact mirror journal; originals untouched', async () => {
    const loan = await createActiveLoan(ctx);
    const before = await balance(loan.id);
    const paid = await repay(ctx, loan.id, { amountPaise: '200000' }); // 1,500.00 interest + 500.00 principal on inst-1
    expect(paid.status).toBe(201);
    const originalEntries = await ctx.db.ledgerEntry.findMany({ where: { transactionId: paid.body.ledgerTransactionId }, orderBy: { id: 'asc' } });

    const res = await reverse(paid.body.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ repaymentId: paid.body.id, amountPaise: '200000', loanReopened: false, loanStatus: 'ACTIVE', reason: REASON });

    // mirror journal: Cash credited, receivables debited by exactly the original allocations
    const rev = await ctx.db.ledgerTransaction.findUniqueOrThrow({ where: { id: res.body.reversalLedgerTransactionId }, include: { entries: { include: { account: true } } } });
    expect(rev.type).toBe('REVERSAL');
    expect(rev.reversesTransactionId).toBe(paid.body.ledgerTransactionId);
    expect(rev.entries.map((e) => [e.account.code, e.direction, e.amountPaise]).sort()).toEqual([
      ['CASH_BANK', 'CREDIT', 200_000n],
      ['INTEREST_RECEIVABLE', 'DEBIT', 150_000n],
      ['LOAN_PRINCIPAL_RECEIVABLE', 'DEBIT', 50_000n],
    ]);
    // original records unchanged
    expect(await ctx.db.ledgerEntry.findMany({ where: { transactionId: paid.body.ledgerTransactionId }, orderBy: { id: 'asc' } })).toEqual(originalEntries);
    expect(await ctx.db.repaymentAllocation.count({ where: { repaymentId: paid.body.id } })).toBe(2);

    // receivables restored: principal back to the disbursed amount; recognised interest is receivable again
    expect(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(10_000_000n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_RECEIVABLE')).toBe(150_000n);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n);
    const after = await balance(loan.id);
    expect(after.payoffAmountPaise).toBe(before.payoffAmountPaise);
    const sched = (await ctx.http().get(`/api/v1/loans/${loan.id}/schedule`).set(auth(ctx.tokens.officer))).body;
    expect(sched.installments[0]).toMatchObject({ paidPrincipalPaise: '0', paidInterestPaise: '0' });

    // history shows the reversal; audit trail has who / why
    const hist = (await ctx.http().get(`/api/v1/loans/${loan.id}/repayments`).set(auth(ctx.tokens.auditor))).body;
    expect(hist.data[0].reversal).toMatchObject({ reason: REASON, ledgerTransactionId: rev.id });
    const audit = await ctx.db.auditLog.findFirstOrThrow({ where: { action: 'REPAYMENT_REVERSED', entityId: paid.body.id } });
    expect(audit.actorRole).toBe('MANAGER');
    expect(audit.after).toMatchObject({ reason: REASON, status: 'REVERSED' });
    await reconciled(loan.id);
    expect((await ledgerIntegrity(ctx.db, loan.id)).unbalanced).toBe(0n);
  });

  it('reopens a CLOSED loan, which can then be repaid and closed again', async () => {
    const loan = await createActiveLoan(ctx, { principalPaise: '2500000', termCount: 6 });
    const payoff = (await balance(loan.id)).payoffAmountPaise as string;
    const closing = await repay(ctx, loan.id, { amountPaise: payoff });
    expect(closing.status).toBe(201);
    expect(closing.body.loanStatus).toBe('CLOSED');

    const res = await reverse(closing.body.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ loanReopened: true, loanStatus: 'ACTIVE' });
    const reopened = await ctx.db.loan.findUniqueOrThrow({ where: { id: loan.id } });
    expect(reopened.status).toBe('ACTIVE');
    expect(reopened.closedAt).toBeNull();
    expect(reopened.lastReopenReversalId).toBe(res.body.id);
    expect(await ctx.db.auditLog.count({ where: { action: 'LOAN_REOPENED', entityId: loan.id } })).toBe(1);
    expect((await balance(loan.id)).payoffAmountPaise).toBe(payoff);
    await reconciled(loan.id);

    // pay again under a new event: closes again
    const again = await repay(ctx, loan.id, { amountPaise: payoff });
    expect(again.status).toBe(201);
    expect(again.body.loanStatus).toBe('CLOSED');
    await reconciled(loan.id);
  });

  it('a duplicate reversal is rejected and leaves no second journal', async () => {
    const loan = await createActiveLoan(ctx);
    const paid = await repay(ctx, loan.id, { amountPaise: '50000' });
    expect((await reverse(paid.body.id)).status).toBe(201);
    const dup = await reverse(paid.body.id, 'Second attempt at the same reversal');
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('REPAYMENT_ALREADY_REVERSED');
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REVERSAL' } })).toBe(1);
  });

  it('10 concurrent reversals of the same repayment: exactly one succeeds', async () => {
    const loan = await createActiveLoan(ctx);
    const paid = await repay(ctx, loan.id, { amountPaise: '75000' });
    const results = await Promise.all(Array.from({ length: 10 }, () => reverse(paid.body.id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.code === 'REPAYMENT_ALREADY_REVERSED')).toHaveLength(9);
    expect(await ctx.db.repaymentReversal.count({ where: { repaymentId: paid.body.id } })).toBe(1);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REVERSAL' } })).toBe(1);
    await reconciled(loan.id);
  });

  it('concurrent reversals and new repayments on one loan serialise and still reconcile', async () => {
    const loan = await createActiveLoan(ctx);
    const first = await Promise.all(Array.from({ length: 4 }, () => repay(ctx, loan.id, { amountPaise: '60000' })));
    expect(first.every((r) => r.status === 201)).toBe(true);
    const mixed = await Promise.all([
      ...first.slice(0, 2).map((r) => reverse(r.body.id)),
      ...Array.from({ length: 4 }, () => repay(ctx, loan.id, { amountPaise: '40000' })),
    ]);
    expect(mixed.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 201]);
    // net cash = 2 x 60,000 kept + 4 x 40,000 new
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 120_000n + 160_000n);
    const rec = await reconciled(loan.id);
    expect(rec.trialBalance.balanced).toBe(true);
  });

  it('reversing an earlier repayment while later ones exist keeps receivables non-negative and reconciled', async () => {
    const loan = await createActiveLoan(ctx);
    const r1 = await repay(ctx, loan.id, { amountPaise: '900000', eventId: `early-${randomUUID()}`, occurredAt: '2026-06-10T05:00:00.000Z' });
    const r2 = await repay(ctx, loan.id, { amountPaise: '900000', eventId: `late-${randomUUID()}`, occurredAt: '2026-06-20T05:00:00.000Z' });
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect((await reverse(r1.body.id)).status).toBe(201);
    expect(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(10_000_000n - BigInt(r2.body.allocations.filter((a: { component: string }) => a.component === 'PRINCIPAL').reduce((s: bigint, a: { amountPaise: string }) => s + BigInt(a.amountPaise), 0n)));
    await reconciled(loan.id);
  });

  it('only managers may reverse; a reason is mandatory; unknown repayments are 404', async () => {
    const loan = await createActiveLoan(ctx);
    const paid = await repay(ctx, loan.id, { amountPaise: '30000' });
    expect((await reverse(paid.body.id, REASON, ctx.tokens.officer)).status).toBe(403);
    expect((await reverse(paid.body.id, REASON, ctx.tokens.auditor)).status).toBe(403);
    expect((await ctx.http().post(`/api/v1/repayments/${paid.body.id}/reversal`).send({ reason: REASON })).status).toBe(401);
    expect((await reverse(paid.body.id, null)).status).toBe(400);
    expect((await reverse(paid.body.id, 'short')).status).toBe(400);
    expect((await reverse(paid.body.id, '     short      ')).status).toBe(400);
    expect((await reverse(randomUUID())).status).toBe(404);
    expect(await ctx.db.repaymentReversal.count({ where: { repaymentId: paid.body.id } })).toBe(0);
  });

  it('replaying the original Idempotency-Key after a reversal returns the stored response and posts nothing', async () => {
    const loan = await createActiveLoan(ctx);
    const key = `rev-replay-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    const paid = await repay(ctx, loan.id, { amountPaise: '45000', eventId }, key);
    expect((await reverse(paid.body.id)).status).toBe(201);
    const replay = await repay(ctx, loan.id, { amountPaise: '45000', eventId }, key);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(1);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n);
  });

  describe('database-level guards', () => {
    it('the generic ledger reversal refuses loan journals (application and SQL)', async () => {
      const { LedgerService } = await import('../../src/ledger/ledger.service');
      const ledger = ctx.app.get(LedgerService);
      const loan = await createActiveLoan(ctx);
      const paid = await repay(ctx, loan.id, { amountPaise: '20000' });
      await expect(ctx.db.$transaction((tx) => ledger.reverse(tx, paid.body.ledgerTransactionId, 'bypass attempt', new Date()))).rejects.toMatchObject({ code: 'REVERSAL_NOT_SUPPORTED' });
      const disb = await ctx.db.ledgerTransaction.findFirstOrThrow({ where: { loanId: loan.id, type: 'DISBURSEMENT' } });
      await expect(ctx.db.$transaction((tx) => ledger.reverse(tx, disb.id, 'bypass attempt', new Date()))).rejects.toMatchObject({ code: 'REVERSAL_NOT_SUPPORTED' });
      // raw SQL bypassing the application: REVERSAL of a repayment journal without a sub-ledger row is rejected at COMMIT
      const [cash, principal] = await Promise.all([
        ctx.db.ledgerAccount.findUniqueOrThrow({ where: { code: 'CASH_BANK' } }),
        ctx.db.ledgerAccount.findUniqueOrThrow({ where: { code: 'LOAN_PRINCIPAL_RECEIVABLE' } }),
      ]);
      await expect(
        ctx.db.$transaction(async (tx) => {
          const t = await tx.ledgerTransaction.create({ data: { type: 'REVERSAL', loanId: loan.id, valueDate: new Date('2026-06-30'), description: 'raw bypass', reversesTransactionId: paid.body.ledgerTransactionId } });
          await tx.ledgerEntry.createMany({
            data: [
              { transactionId: t.id, accountId: cash.id, loanId: loan.id, direction: 'CREDIT', amountPaise: 20_000n },
              { transactionId: t.id, accountId: principal.id, loanId: loan.id, direction: 'DEBIT', amountPaise: 20_000n },
            ],
          });
        }),
      ).rejects.toThrow(/REVERSAL_WITHOUT_SUBLEDGER|REVERSAL_NOT_MIRROR/);
      expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'REVERSAL' } })).toBe(0);
    });

    it('reversal rows are immutable and a CLOSED loan cannot be reopened without a reversal', async () => {
      const loan = await createActiveLoan(ctx, { principalPaise: '2500000', termCount: 6 });
      const payoff = (await balance(loan.id)).payoffAmountPaise as string;
      const closing = await repay(ctx, loan.id, { amountPaise: payoff });
      expect(closing.body.loanStatus).toBe('CLOSED');
      await expect(ctx.db.$executeRawUnsafe(`UPDATE loans SET status='ACTIVE', closed_at=NULL WHERE id='${loan.id}'`)).rejects.toThrow(/INVALID_LOAN_TRANSITION/);
      const res = await reverse(closing.body.id);
      expect(res.status).toBe(201);
      await expect(ctx.db.$executeRawUnsafe(`UPDATE repayment_reversals SET reason='tampered reason text' WHERE id='${res.body.id}'`)).rejects.toThrow(/IMMUTABLE_RECORD/);
      await expect(ctx.db.$executeRawUnsafe(`DELETE FROM repayment_reversals WHERE id='${res.body.id}'`)).rejects.toThrow(/IMMUTABLE_RECORD/);
    });
  });
});
