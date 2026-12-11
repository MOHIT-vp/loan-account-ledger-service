import { randomUUID } from 'node:crypto';
import { addDays, formatIsoDate, parseIsoDate } from '../../src/common/dates';
import { dailySimpleCharge } from '../../src/finance/charges';
import { auth, createActiveLoan, createBorrower, createTestApp, ledgerIntegrity, loanAccountBalance, repay, TestCtx } from './helpers';

describe('Financial edge cases against real PostgreSQL', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  const get = (path: string, token = ctx.tokens.auditor) => ctx.http().get(path).set(auth(token));

  it('zero-interest product: no interest is ever recognised and the exact principal closes the loan', async () => {
    const code = `ZERO_${randomUUID().slice(0, 8).toUpperCase()}`;
    await ctx.db.loanProduct.create({
      data: { code, name: 'Zero-rate test product', interestMethod: 'REDUCING_BALANCE', frequency: 'MONTHLY', annualRateBps: 0, minTerm: 1, maxTerm: 24, minPrincipalPaise: 100n, maxPrincipalPaise: 100_000_000n, overdueInterestRateBps: 0, penaltyRateBps: 0, graceDays: 0 },
    });
    const b = await createBorrower(ctx);
    const loan = (await ctx.http().post('/api/v1/loans').set(auth(ctx.tokens.officer)).send({ borrowerId: b.id, productCode: code, principalPaise: '1000000', termCount: 3 })).body;
    expect((await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2026-06-01' })).status).toBe(200);
    const sched = (await get(`/api/v1/loans/${loan.id}/schedule`)).body;
    expect(sched.installments.map((i: { principalPaise: string; interestPaise: string }) => [i.principalPaise, i.interestPaise])).toEqual([['333333', '0'], ['333333', '0'], ['333334', '0']]);
    expect((await get(`/api/v1/loans/${loan.id}/balance`)).body.payoffAmountPaise).toBe('1000000');
    expect((await repay(ctx, loan.id, { amountPaise: '1000001' })).status).toBe(422);
    const paid = await repay(ctx, loan.id, { amountPaise: '1000000' });
    expect(paid.status).toBe(201);
    expect(paid.body.loanStatus).toBe('CLOSED');
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'INTEREST_RECOGNITION' } })).toBe(0);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME')).toBe(0n);
  });

  it('month-end disbursement (31 Jan) produces clamped due dates through the API', async () => {
    const loan = await createActiveLoan(ctx, { termCount: 6, disbursementDate: '2026-01-31' });
    const dues = (await get(`/api/v1/loans/${loan.id}/schedule`)).body.installments.map((i: { dueDate: string }) => i.dueDate);
    expect(dues).toEqual(['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31']);
  });

  it('overpayment boundary: payoff + 1 paise is rejected with nothing written; exact payoff closes', async () => {
    const loan = await createActiveLoan(ctx, { principalPaise: '2500000', termCount: 6 });
    const payoff = BigInt((await get(`/api/v1/loans/${loan.id}/balance`)).body.payoffAmountPaise);
    const over = await repay(ctx, loan.id, { amountPaise: (payoff + 1n).toString() });
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({ code: 'OVERPAYMENT', details: { totalOutstandingPaise: payoff.toString() } });
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(0);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id } })).toBe(1); // disbursement only
    const rejected = await ctx.db.repaymentEvent.findFirstOrThrow({ where: { loanId: loan.id, outcome: 'REJECTED' } });
    expect(rejected.errorCode).toBe('OVERPAYMENT');
    const exact = await repay(ctx, loan.id, { amountPaise: payoff.toString() });
    expect(exact.body.loanStatus).toBe('CLOSED');
    expect(exact.body.balancesAfter).toEqual({ principalOutstandingPaise: '0', interestReceivablePaise: '0', penaltyReceivablePaise: '0' });
  });

  it('idempotency conflicts: a key reused on another loan, or an eventId reused with a different amount, is 409', async () => {
    const [a, b] = await Promise.all([createActiveLoan(ctx), createActiveLoan(ctx)]);
    const key = `conf-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    expect((await repay(ctx, a.id, { amountPaise: '10000', eventId }, key)).status).toBe(201);
    const otherLoan = await repay(ctx, b.id, { amountPaise: '10000', eventId }, key);
    expect([otherLoan.status, otherLoan.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    const otherAmount = await repay(ctx, a.id, { amountPaise: '10001', eventId }, `conf-${randomUUID()}`);
    expect([otherAmount.status, otherAmount.body.code]).toEqual([409, 'EVENT_ID_CONFLICT']);
    const otherTime = await repay(ctx, a.id, { amountPaise: '10000', eventId, occurredAt: '2026-06-28T05:00:00.000Z' }, `conf-${randomUUID()}`);
    expect([otherTime.status, otherTime.body.code]).toEqual([409, 'EVENT_ID_CONFLICT']);
    expect(await ctx.db.repayment.count({ where: { loanId: { in: [a.id, b.id] } } })).toBe(1);
  });

  it('duplicate source-event ids under many keys in parallel post exactly once', async () => {
    const loan = await createActiveLoan(ctx);
    const eventId = `evt-par-${randomUUID()}`;
    const res = await Promise.all(Array.from({ length: 8 }, () => repay(ctx, loan.id, { amountPaise: '25000', eventId }, `dup-${randomUUID()}`)));
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect(res.filter((r) => r.headers['x-delivery-outcome'] === 'DUPLICATE_EVENT')).toHaveLength(7);
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(1);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-10_000_000n + 25_000n);
  });

  it('accrual catch-up: two runs produce contiguous, non-overlapping periods with exact amounts; earlier dates add nothing', async () => {
    // MONTHLY_EMI: overdue interest 18% p.a. on unpaid principal from due+1; penalty 24% p.a. on unpaid P+I from due+grace(5)+1
    const loan = await createActiveLoan(ctx, { termCount: 6, disbursementDate: '2026-01-31' });
    const sched = (await get(`/api/v1/loans/${loan.id}/schedule`)).body.installments;
    const run = (asOfDate: string) => ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate });
    expect((await run('2026-03-15')).status).toBe(200);
    expect((await run('2026-04-10')).status).toBe(200);
    const recs = await ctx.db.accrualRecord.findMany({ where: { loanId: loan.id, installment: { seq: 1 }, chargeType: { in: ['OVERDUE_INTEREST', 'PENALTY'] } }, orderBy: [{ chargeType: 'asc' }, { periodStart: 'asc' }] });
    const view = recs.map((r) => [r.chargeType, formatIsoDate(r.periodStart), formatIsoDate(r.periodEnd), r.amountPaise]);
    const p1 = BigInt(sched[0].principalPaise);
    const t1 = BigInt(sched[0].totalPaise);
    expect(view).toEqual([
      ['OVERDUE_INTEREST', '2026-03-01', '2026-03-15', dailySimpleCharge(p1, 1800, 15)],
      ['OVERDUE_INTEREST', '2026-03-16', '2026-04-10', dailySimpleCharge(p1, 1800, 26)],
      ['PENALTY', '2026-03-06', '2026-03-15', dailySimpleCharge(t1, 2400, 10)],
      ['PENALTY', '2026-03-16', '2026-04-10', dailySimpleCharge(t1, 2400, 26)],
    ]);
    const count = await ctx.db.accrualRecord.count({ where: { loanId: loan.id } });
    expect((await run('2026-03-20')).status).toBe(200); // earlier than the last accrued date: nothing new for this loan
    expect(await ctx.db.accrualRecord.count({ where: { loanId: loan.id } })).toBe(count);
    expect((await run(formatIsoDate(addDays(parseIsoDate('2026-06-30'), 1)))).status).toBe(422); // never in the future
    const rec = (await get(`/api/v1/ledger/reconciliation?loanId=${loan.id}`)).body;
    expect(rec.loans.loansWithMismatches).toBe(0);
  });

  it('database constraints reject invalid rows even when the application is bypassed', async () => {
    const loan = await createActiveLoan(ctx);
    const inst = await ctx.db.scheduleInstallment.findFirstOrThrow({ where: { loanId: loan.id, seq: 1 } });
    const cash = await ctx.db.ledgerAccount.findUniqueOrThrow({ where: { code: 'CASH_BANK' } });
    const disb = await ctx.db.ledgerTransaction.findFirstOrThrow({ where: { loanId: loan.id, type: 'DISBURSEMENT' } });
    const cases: [string, () => Promise<unknown>, RegExp][] = [
      ['negative ledger amount', () => ctx.db.$executeRawUnsafe(`INSERT INTO ledger_entries (transaction_id, account_id, loan_id, direction, amount_paise) VALUES ('${disb.id}','${cash.id}','${loan.id}','DEBIT',-1)`), /ledger_entries_amount_chk|IMMUTABLE|check constraint/i],
      ['second disbursement journal', () => ctx.db.$executeRawUnsafe(`INSERT INTO ledger_transactions (id, type, loan_id, value_date, description) VALUES (gen_random_uuid(),'DISBURSEMENT','${loan.id}','2026-06-30','dup')`), /23505|one_disbursement_per_loan|duplicate key/i],
      ['schedule total mismatch', () => ctx.db.$executeRawUnsafe(`INSERT INTO schedule_installments (id, loan_id, seq, due_date, opening_balance_paise, principal_paise, interest_paise, total_paise, closing_balance_paise) VALUES (gen_random_uuid(),'${loan.id}',99,'2027-01-01',100,100,1,100,0)`), /schedule_amounts_chk/],
      ['overlapping accrual periods', async () => {
        await ctx.db.$transaction(async (tx) => {
          const t = await tx.ledgerTransaction.create({ data: { type: 'ACCRUAL', loanId: loan.id, valueDate: new Date('2026-06-30'), description: 'overlap test' } });
          await tx.$executeRawUnsafe(`INSERT INTO accrual_records (id, loan_id, installment_id, charge_type, period_start, period_end, days, base_paise, rate_bps, amount_paise, ledger_transaction_id) VALUES
            (gen_random_uuid(),'${loan.id}','${inst.id}','PENALTY','2026-07-10','2026-07-12',3,100,100,1,'${t.id}'),
            (gen_random_uuid(),'${loan.id}','${inst.id}','PENALTY','2026-07-12','2026-07-13',2,100,100,1,'${t.id}')`);
        });
      }, /accrual_records_no_overlap|conflicting key/i],
      ['loan contract change', () => ctx.db.$executeRawUnsafe(`UPDATE loans SET annual_rate_bps = 1 WHERE id='${loan.id}'`), /IMMUTABLE_CONTRACT/],
      ['loan deletion', () => ctx.db.$executeRawUnsafe(`DELETE FROM loans WHERE id='${loan.id}'`), /IMMUTABLE_RECORD/],
      ['backwards lifecycle', () => ctx.db.$executeRawUnsafe(`UPDATE loans SET status='CREATED', disbursed_at=NULL, disbursement_date=NULL WHERE id='${loan.id}'`), /INVALID_LOAN_TRANSITION|IMMUTABLE_CONTRACT/],
      ['audit log delete', () => ctx.db.$executeRawUnsafe(`DELETE FROM audit_logs WHERE id = (SELECT MIN(id) FROM audit_logs)`), /IMMUTABLE_RECORD/],
      ['audit log truncate', () => ctx.db.$executeRawUnsafe(`TRUNCATE audit_logs`), /IMMUTABLE_RECORD/],
      ['delivery log edit', () => ctx.db.$executeRawUnsafe(`UPDATE repayment_events SET http_status = 200`), /IMMUTABLE_RECORD/],
    ];
    for (const [name, fn, pattern] of cases) {
      let error: unknown;
      try { await fn(); } catch (e) { error = e; }
      expect([name, error instanceof Error ? pattern.test(error.message) || error.message : `no error`]).toEqual([name, true]);
    }
    expect((await ledgerIntegrity(ctx.db, loan.id)).unbalanced).toBe(0n);
  });

  it('a failure in the middle of a repayment rolls back journal, allocations, key and audit together', async () => {
    const loan = await createActiveLoan(ctx);
    const key = `rb-${randomUUID()}`;
    const fn = `fail_alloc_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await ctx.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected allocation failure'; END; $$ LANGUAGE plpgsql`);
    await ctx.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON repayment_allocations FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    const counts = async () => ({
      txns: await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id } }),
      reps: await ctx.db.repayment.count({ where: { loanId: loan.id } }),
      keys: await ctx.db.idempotencyRecord.count({ where: { key } }),
      audit: await ctx.db.auditLog.count({ where: { action: 'REPAYMENT_POSTED', after: { path: ['loanId'], equals: loan.id } } }),
    });
    try {
      const r = await repay(ctx, loan.id, { amountPaise: '300000' }, key);
      expect(r.status).toBe(500);
      expect(await counts()).toEqual({ txns: 1, reps: 0, keys: 0, audit: 0 });
    } finally {
      await ctx.db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON repayment_allocations`);
      await ctx.db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
    expect((await repay(ctx, loan.id, { amountPaise: '300000' }, key)).status).toBe(201);
    expect(await counts()).toEqual({ txns: 3, reps: 1, keys: 1, audit: 1 }); // disbursement + recognition + repayment
  });

  it('unauthorized operations change nothing: auditors cannot post, officers cannot disburse, reverse or run accruals', async () => {
    const loan = await createActiveLoan(ctx);
    const before = await ledgerIntegrity(ctx.db, loan.id);
    expect((await repay(ctx, loan.id, { amountPaise: '10000' }, undefined, ctx.tokens.auditor)).status).toBe(403);
    const paid = await repay(ctx, loan.id, { amountPaise: '10000' });
    expect((await ctx.http().post(`/api/v1/repayments/${paid.body.id}/reversal`).set(auth(ctx.tokens.officer)).send({ reason: 'not allowed for officers' })).status).toBe(403);
    expect((await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.auditor)).send({})).status).toBe(403);
    expect((await ctx.http().post('/api/v1/borrowers').set(auth(ctx.tokens.auditor)).send({ fullName: 'Nope Person', phone: '+919800000000' })).status).toBe(403);
    const after = await ledgerIntegrity(ctx.db, loan.id);
    expect(after.txns - before.txns).toBe(2n); // only the officer's repayment (+ interest recognition)
    expect(await ctx.db.repaymentReversal.count({ where: { loanId: loan.id } })).toBe(0);
  });

  it('reconciliation holds globally after a mix of disbursements, repayments, accruals, closures and reversals', async () => {
    const loans = await Promise.all([
      createActiveLoan(ctx, { productCode: 'WEEKLY_GROUP', principalPaise: '2600000', termCount: 24, disbursementDate: '2026-03-02' }),
      createActiveLoan(ctx, { productCode: 'FLAT_RATE', principalPaise: '5000000', termCount: 12, disbursementDate: '2026-02-15' }),
      createActiveLoan(ctx, { productCode: 'MONTHLY_EMI', principalPaise: '2500000', termCount: 6, disbursementDate: '2026-04-30' }),
    ]);
    expect((await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-15' })).status).toBe(200);
    const posted = [];
    for (const l of loans) for (const amt of ['123457', '98765', '500001']) posted.push(await repay(ctx, l.id, { amountPaise: amt }));
    expect(posted.every((r) => r.status === 201)).toBe(true);
    const payoff = (await get(`/api/v1/loans/${loans[2].id}/balance`)).body.payoffAmountPaise;
    const closing = await repay(ctx, loans[2].id, { amountPaise: payoff });
    expect(closing.body.loanStatus).toBe('CLOSED');
    for (const r of [posted[1], posted[4], closing]) {
      expect((await ctx.http().post(`/api/v1/repayments/${r.body.id}/reversal`).set(auth(ctx.tokens.manager)).send({ reason: 'mixed-operation reconciliation check' })).status).toBe(201);
    }
    expect((await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-29' })).status).toBe(200);
    const rec = (await get('/api/v1/ledger/reconciliation')).body;
    expect(rec.trialBalance).toMatchObject({ balanced: true, differencePaise: '0', unbalancedTransactionCount: 0 });
    if (rec.loans.loansWithMismatches !== 0) throw new Error(JSON.stringify(rec.loans.mismatches));
    expect(rec.reconciled).toBe(true);
    expect((await ctx.db.loan.findUniqueOrThrow({ where: { id: loans[2].id } })).status).toBe('ACTIVE');
  });
});
