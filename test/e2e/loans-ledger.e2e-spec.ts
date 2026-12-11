import { parseIsoDate } from '../../src/common/dates';
import { buildSchedule } from '../../src/finance/schedule';
import { auth, createActiveLoan, createLoan, createTestApp, ledgerIntegrity, loanAccountBalance, TestCtx } from './helpers';

describe('Loans, disbursement and double-entry ledger', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  it('creates a loan in CREATED with a snapshot of product terms; validates inputs', async () => {
    const loan = await createLoan(ctx, { productCode: 'WEEKLY_GROUP', principalPaise: '2600000', termCount: 24 });
    const row = await ctx.db.loan.findUniqueOrThrow({ where: { id: loan.id } });
    expect(row.status).toBe('CREATED');
    expect(row.annualRateBps).toBe(2600);
    expect((row.termsSnapshot as { productCode: string }).productCode).toBe('WEEKLY_GROUP');

    const b = (await ctx.http().post('/api/v1/borrowers').set(auth(ctx.tokens.officer)).send({ fullName: 'Valid Synthetic', phone: '+919844444444' })).body;
    const bad = async (body: object) => (await ctx.http().post('/api/v1/loans').set(auth(ctx.tokens.officer)).send({ borrowerId: b.id, productCode: 'MONTHLY_EMI', principalPaise: '5000000', termCount: 12, ...body })).status;
    expect(await bad({ principalPaise: '-5000000' })).toBe(400);
    expect(await bad({ principalPaise: '50000.50' })).toBe(400);
    expect(await bad({ principalPaise: 0 })).toBe(400);
    expect(await bad({ termCount: 2.5 })).toBe(400);
    expect(await bad({ termCount: 60 })).toBe(422); // product max 36
    expect(await bad({ principalPaise: '100' })).toBe(422); // below product minimum
    expect(await bad({ productCode: 'NOPE' })).toBe(404);
    expect(await bad({ unexpected: true })).toBe(400);
  });

  it('later product changes do not alter existing contracts', async () => {
    const loan = await createActiveLoan(ctx, { productCode: 'FLAT_RATE', principalPaise: '5000000', termCount: 12 });
    const before = (await ctx.http().get(`/api/v1/loans/${loan.id}/schedule`).set(auth(ctx.tokens.officer))).body;
    await ctx.db.loanProduct.update({ where: { code: 'FLAT_RATE' }, data: { annualRateBps: 9999 } });
    try {
      const after = (await ctx.http().get(`/api/v1/loans/${loan.id}/schedule`).set(auth(ctx.tokens.officer))).body;
      expect(after.totals).toEqual(before.totals);
      expect((await ctx.db.loan.findUniqueOrThrow({ where: { id: loan.id } })).annualRateBps).toBe(1400);
      await expect(ctx.db.loan.update({ where: { id: loan.id }, data: { annualRateBps: 1 } })).rejects.toThrow(/IMMUTABLE_CONTRACT/);
    } finally {
      await ctx.db.loanProduct.update({ where: { code: 'FLAT_RATE' }, data: { annualRateBps: 1400 } });
    }
  });

  it('disburses: persists the exact schedule and posts Dr principal receivable / Cr cash', async () => {
    const loan = await createLoan(ctx, { productCode: 'MONTHLY_EMI', principalPaise: '10000000', termCount: 12 });
    const res = await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2026-05-15' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACTIVE');

    const expected = buildSchedule({ principalPaise: 10_000_000n, annualRateBps: 1800, termCount: 12, method: 'REDUCING_BALANCE', frequency: 'MONTHLY', disbursementDate: parseIsoDate('2026-05-15') });
    const rows = await ctx.db.scheduleInstallment.findMany({ where: { loanId: loan.id }, orderBy: { seq: 'asc' } });
    expect(rows.map((r) => [r.seq, r.dueDate.toISOString().slice(0, 10), r.principalPaise, r.interestPaise])).toEqual(
      expected.map((l) => [l.seq, l.dueDate.toISOString().slice(0, 10), l.principalPaise, l.interestPaise]),
    );
    expect(rows.reduce((s, r) => s + r.principalPaise, 0n)).toBe(10_000_000n);

    const txns = await ctx.db.ledgerTransaction.findMany({ where: { loanId: loan.id }, include: { entries: { include: { account: true } } } });
    expect(txns).toHaveLength(1);
    expect(txns[0].type).toBe('DISBURSEMENT');
    expect(txns[0].entries.map((e) => [e.account.code, e.direction, e.amountPaise]).sort()).toEqual([
      ['CASH_BANK', 'CREDIT', 10_000_000n],
      ['LOAN_PRINCIPAL_RECEIVABLE', 'DEBIT', 10_000_000n],
    ]);
    // balance endpoint derives from ledger
    const bal = (await ctx.http().get(`/api/v1/loans/${loan.id}/balance`).set(auth(ctx.tokens.officer))).body;
    expect(bal.principalOutstandingPaise).toBe('10000000');
    expect(BigInt(bal.principalOutstandingPaise)).toBe(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE'));
  });

  it('prevents duplicate disbursement (sequential and 8 concurrent requests)', async () => {
    const loan = await createLoan(ctx);
    const results = await Promise.all(Array.from({ length: 8 }, () => ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2026-06-01' })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.code === 'LOAN_ALREADY_DISBURSED')).toHaveLength(7);
    const again = await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({});
    expect(again.status).toBe(409);
    expect(await ctx.db.ledgerTransaction.count({ where: { loanId: loan.id, type: 'DISBURSEMENT' } })).toBe(1);
    expect(await ctx.db.scheduleInstallment.count({ where: { loanId: loan.id } })).toBe(12);
    expect(await loanAccountBalance(ctx.db, loan.id, 'LOAN_PRINCIPAL_RECEIVABLE')).toBe(10_000_000n);
  });

  it('rejects future and too-old disbursement dates', async () => {
    const loan = await createLoan(ctx);
    expect((await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2026-07-01' })).status).toBe(422);
    expect((await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2024-01-01' })).status).toBe(422);
    expect((await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: '2026-02-30' })).status).toBe(400);
  });

  it('database rejects an unbalanced journal at COMMIT, and posted entries are immutable', async () => {
    const loan = await createActiveLoan(ctx);
    const cash = await ctx.db.ledgerAccount.findUniqueOrThrow({ where: { code: 'CASH_BANK' } });
    const inc = await ctx.db.ledgerAccount.findUniqueOrThrow({ where: { code: 'INTEREST_INCOME' } });
    const before = await ctx.db.ledgerTransaction.count();
    await expect(
      ctx.db.$transaction(async (tx) => {
        const t = await tx.ledgerTransaction.create({ data: { type: 'ACCRUAL', valueDate: new Date(), description: 'deliberately unbalanced' } });
        await tx.ledgerEntry.createMany({ data: [
          { transactionId: t.id, accountId: cash.id, direction: 'DEBIT', amountPaise: 100n },
          { transactionId: t.id, accountId: inc.id, direction: 'CREDIT', amountPaise: 99n },
        ] });
      }),
    ).rejects.toThrow(/LEDGER_UNBALANCED/);
    // single-entry and entry-less transactions are rejected too
    await expect(ctx.db.$transaction(async (tx) => { await tx.ledgerTransaction.create({ data: { type: 'ACCRUAL', valueDate: new Date(), description: 'empty' } }); })).rejects.toThrow(/LEDGER_UNBALANCED/);
    // non-positive amounts rejected by CHECK
    await expect(ctx.db.$transaction(async (tx) => {
      const t = await tx.ledgerTransaction.create({ data: { type: 'ACCRUAL', valueDate: new Date(), description: 'zero' } });
      await tx.ledgerEntry.createMany({ data: [
        { transactionId: t.id, accountId: cash.id, direction: 'DEBIT', amountPaise: 0n },
        { transactionId: t.id, accountId: inc.id, direction: 'CREDIT', amountPaise: 0n },
      ] });
    })).rejects.toThrow();
    expect(await ctx.db.ledgerTransaction.count()).toBe(before);

    const entry = await ctx.db.ledgerEntry.findFirstOrThrow({ where: { loanId: loan.id } });
    await expect(ctx.db.ledgerEntry.update({ where: { id: entry.id }, data: { amountPaise: 1n } })).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(ctx.db.ledgerEntry.delete({ where: { id: entry.id } })).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(ctx.db.$executeRawUnsafe('TRUNCATE ledger_entries CASCADE')).rejects.toThrow(/IMMUTABLE_RECORD/);
    // invalid lifecycle transition blocked by the DB guard
    await expect(ctx.db.$executeRaw`UPDATE loans SET status = 'CREATED', disbursed_at = NULL, disbursement_date = NULL WHERE id = ${loan.id}::uuid`).rejects.toThrow(/INVALID_LOAN_TRANSITION|IMMUTABLE_CONTRACT/);

    const integrity = await ledgerIntegrity(ctx.db);
    expect(integrity.unbalanced).toBe(0n);
    expect(integrity.underfilled).toBe(0n);
    expect(integrity.debits).toBe(integrity.credits);
  });

  it('exposes ledger transactions, trial balance and reconciliation to auditors', async () => {
    const loan = await createActiveLoan(ctx);
    const txns = await ctx.http().get(`/api/v1/ledger/transactions?loanId=${loan.id}`).set(auth(ctx.tokens.auditor));
    expect(txns.status).toBe(200);
    expect(txns.body.total).toBe(1);
    const one = await ctx.http().get(`/api/v1/ledger/transactions/${txns.body.data[0].id}`).set(auth(ctx.tokens.auditor));
    expect(one.body.entries).toHaveLength(2);
    const tb = await ctx.http().get('/api/v1/ledger/trial-balance').set(auth(ctx.tokens.auditor));
    expect(tb.body.balanced).toBe(true);
    expect(tb.body.differencePaise).toBe('0');
    expect(tb.body.unbalancedTransactionCount).toBe(0);
    const rec = await ctx.http().get('/api/v1/ledger/reconciliation').set(auth(ctx.tokens.auditor));
    expect(rec.body.reconciled).toBe(true);
    expect(rec.body.loans.loansWithMismatches).toBe(0);
  });

  it('reversal posts a mirror-image transaction and can be applied only once', async () => {
    const { LedgerService } = await import('../../src/ledger/ledger.service');
    const { PrismaService } = await import('../../src/prisma/prisma.service');
    const ledger = ctx.app.get(LedgerService);
    const prisma = ctx.app.get(PrismaService);
    // A loan-independent mis-posting, corrected by reversal (no sub-ledger counterpart involved).
    const wrong = await prisma.$transaction((tx) => ledger.post(tx, {
      type: 'ACCRUAL', loanId: null, valueDate: new Date('2026-06-30T00:00:00Z'), description: 'test mis-posting',
      lines: [{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 12_345n }, { account: 'PENALTY_INCOME', direction: 'CREDIT', amountPaise: 12_345n }],
    }));
    const rev = await prisma.$transaction((tx) => ledger.reverse(tx, wrong.id, 'test correction', new Date('2026-06-30T00:00:00Z')));
    const entries = await ctx.db.ledgerEntry.findMany({ where: { transactionId: rev.id }, include: { account: true } });
    expect(entries.map((e) => [e.account.code, e.direction, e.amountPaise]).sort()).toEqual([['CASH_BANK', 'CREDIT', 12_345n], ['PENALTY_INCOME', 'DEBIT', 12_345n]]);
    expect((await ctx.db.ledgerTransaction.findUniqueOrThrow({ where: { id: rev.id } })).reversesTransactionId).toBe(wrong.id);
    await expect(prisma.$transaction((tx) => ledger.reverse(tx, wrong.id, 'again', new Date()))).rejects.toThrow();
    await expect(prisma.$transaction((tx) => ledger.reverse(tx, rev.id, 'reverse a reversal', new Date()))).rejects.toThrow();
    const integrity = await ledgerIntegrity(ctx.db);
    expect(integrity.unbalanced).toBe(0n);
  });
});
