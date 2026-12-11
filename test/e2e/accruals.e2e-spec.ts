import { SchedulerRegistry } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import { AccrualScheduler } from '../../src/accruals/accruals.scheduler';
import { AccrualsService } from '../../src/accruals/accruals.service';
import { addDays, daysBetween, parseIsoDate } from '../../src/common/dates';
import { dailySimpleCharge } from '../../src/finance/charges';
import { buildSchedule } from '../../src/finance/schedule';
import { auth, createActiveLoan, createTestApp, ledgerIntegrity, loanAccountBalance, repay, TestCtx } from './helpers';

// WEEKLY_GROUP: 26% reducing balance, overdue interest 26% p.a., penalty 36% p.a., grace 3 days.
const DISB = '2026-05-04';
const sched = buildSchedule({ principalPaise: 2_600_000n, annualRateBps: 2600, termCount: 24, method: 'REDUCING_BALANCE', frequency: 'WEEKLY', disbursementDate: parseIsoDate(DISB) });

/** Independent re-statement of the accrual policy for instalments with nothing paid. */
function expectedCharges(seqs: number[], from: Record<number, string | undefined>, asOf: string) {
  const a = parseIsoDate(asOf);
  let overdue = 0n;
  let penalty = 0n;
  for (const seq of seqs) {
    const l = sched[seq - 1];
    if (l.dueDate >= a) continue;
    const oiStart = from[seq] ? addDays(parseIsoDate(from[seq]!), 1) : addDays(l.dueDate, 1);
    if (oiStart <= a) overdue += dailySimpleCharge(l.principalPaise, 2600, daysBetween(oiStart, a) + 1);
    const graceStart = addDays(l.dueDate, 4);
    const pStart = from[seq] ? (addDays(parseIsoDate(from[seq]!), 1) > graceStart ? addDays(parseIsoDate(from[seq]!), 1) : graceStart) : graceStart;
    if (pStart <= a) penalty += dailySimpleCharge(l.totalPaise, 3600, daysBetween(pStart, a) + 1);
  }
  return { overdue, penalty };
}

describe('Scheduled interest & penalty accrual', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  const sums = async (loanId: string) => {
    const g = await ctx.db.accrualRecord.groupBy({ by: ['chargeType'], where: { loanId }, _sum: { amountPaise: true }, _count: true });
    return Object.fromEntries(g.map((x) => [x.chargeType, { sum: x._sum.amountPaise, n: x._count }]));
  };

  it('accrues exact charges on overdue instalments, skips settled ones, and is idempotent across repeated and concurrent runs', async () => {
    const loan = await createActiveLoan(ctx, { productCode: 'WEEKLY_GROUP', principalPaise: '2600000', termCount: 24, disbursementDate: DISB });
    // Settle instalments 1 and 2 exactly (posted before any accrual run).
    const paid = sched[0].totalPaise + sched[1].totalPaise;
    expect((await repay(ctx, loan.id, { amountPaise: paid.toString(), occurredAt: '2026-05-18T05:00:00.000Z' })).status).toBe(201);

    // Two concurrent runs for the same date -> charges posted exactly once.
    const [r1, r2] = await Promise.all([
      ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-20' }),
      ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-20' }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const s1 = await sums(loan.id);
    // instalments due <= 06-20: seq 1..7 (06-15 is seq 6, 06-22 is seq 7 -> not due). seq 1-2 recognised at collection.
    const dueSeqs = sched.filter((l) => l.dueDate <= parseIsoDate('2026-06-20')).map((l) => l.seq);
    expect(dueSeqs).toEqual([1, 2, 3, 4, 5, 6]);
    const exp1 = expectedCharges([3, 4, 5, 6], {}, '2026-06-20');
    expect(s1.CONTRACTUAL_INTEREST.sum).toBe(sched.slice(0, 6).reduce((s, l) => s + l.interestPaise, 0n));
    expect(s1.OVERDUE_INTEREST.sum).toBe(exp1.overdue);
    expect(s1.PENALTY.sum).toBe(exp1.penalty);
    // settled instalments were never charged
    const settledIds = (await ctx.db.scheduleInstallment.findMany({ where: { loanId: loan.id, seq: { in: [1, 2] } } })).map((i) => i.id);
    expect(await ctx.db.accrualRecord.count({ where: { installmentId: { in: settledIds }, chargeType: { not: 'CONTRACTUAL_INTEREST' } } })).toBe(0);

    // Re-running the same date (e.g. after a restart) adds nothing.
    const again = await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-20' });
    expect(again.status).toBe(200);
    expect(await sums(loan.id)).toEqual(s1);

    // A later run (missed days 06-21..06-30 caught up) only adds the new periods.
    await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-06-30' });
    const s2 = await sums(loan.id);
    const incOld = expectedCharges([3, 4, 5, 6], { 3: '2026-06-20', 4: '2026-06-20', 5: '2026-06-20', 6: '2026-06-20' }, '2026-06-30');
    const incNew = expectedCharges([7, 8], {}, '2026-06-30'); // seq 7 due 06-22, seq 8 due 06-29 (in grace)
    expect(s2.OVERDUE_INTEREST.sum).toBe(exp1.overdue + incOld.overdue + incNew.overdue);
    expect(s2.PENALTY.sum).toBe(exp1.penalty + incOld.penalty + incNew.penalty);
    expect(s2.CONTRACTUAL_INTEREST.sum).toBe(sched.slice(0, 8).reduce((s, l) => s + l.interestPaise, 0n));
    // seq 8 is within its 3-day grace period on 06-30: overdue interest but no penalty
    const inst8 = await ctx.db.scheduleInstallment.findFirstOrThrow({ where: { loanId: loan.id, seq: 8 } });
    expect(await ctx.db.accrualRecord.count({ where: { installmentId: inst8.id, chargeType: 'PENALTY' } })).toBe(0);
    expect(await ctx.db.accrualRecord.count({ where: { installmentId: inst8.id, chargeType: 'OVERDUE_INTEREST' } })).toBe(1);

    // Ledger agrees with accrual records; distinct income accounts.
    expect(await loanAccountBalance(ctx.db, loan.id, 'OVERDUE_INTEREST_INCOME')).toBe(-s2.OVERDUE_INTEREST.sum!);
    expect(await loanAccountBalance(ctx.db, loan.id, 'PENALTY_RECEIVABLE')).toBe(s2.PENALTY.sum);
    expect(await loanAccountBalance(ctx.db, loan.id, 'PENALTY_INCOME')).toBe(-s2.PENALTY.sum!);
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME')).toBe(-s2.CONTRACTUAL_INTEREST.sum!);
    // DB rejects an overlapping period even if application logic were bypassed
    const rec = await ctx.db.accrualRecord.findFirstOrThrow({ where: { loanId: loan.id, chargeType: 'PENALTY' } });
    await expect(ctx.db.$transaction(async (tx) => {
      await tx.accrualRecord.create({ data: { loanId: loan.id, installmentId: rec.installmentId, chargeType: 'PENALTY', periodStart: rec.periodStart, periodEnd: addDays(rec.periodEnd, 1), days: daysBetween(rec.periodStart, addDays(rec.periodEnd, 1)) + 1, basePaise: 1n, rateBps: 1, amountPaise: 1n, ledgerTransactionId: rec.ledgerTransactionId } });
    })).rejects.toThrow();

    // Contractual interest collected after accrual is not recognised twice: pay seq 3 interest.
    const incomeBefore = await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME');
    await repay(ctx, loan.id, { amountPaise: '100000' });
    expect(await loanAccountBalance(ctx.db, loan.id, 'INTEREST_INCOME')).toBe(incomeBefore);
    const recon = await ctx.http().get(`/api/v1/ledger/reconciliation?loanId=${loan.id}`).set(auth(ctx.tokens.auditor));
    expect(recon.body.loans.loansWithMismatches).toBe(0);
    expect(await ctx.db.auditLog.count({ where: { entityId: loan.id, action: 'CHARGES_ACCRUED', actorRole: 'SYSTEM' } })).toBe(2);
    expect((await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.manager)).send({ asOfDate: '2026-07-01' })).status).toBe(422);
  });

  it('runs safely concurrently with repayments on the same loan', async () => {
    const loan = await createActiveLoan(ctx, { productCode: 'WEEKLY_GROUP', principalPaise: '2600000', termCount: 24, disbursementDate: DISB });
    const accrual = ctx.app.get(AccrualsService);
    const jobs: Promise<unknown>[] = [
      accrual.accrueLoan(loan.id, parseIsoDate('2026-06-30'), null),
      ...Array.from({ length: 6 }, () => repay(ctx, loan.id, { amountPaise: '75000' }, `acc-${randomUUID()}`)),
      accrual.accrueLoan(loan.id, parseIsoDate('2026-06-30'), null),
    ];
    const results = await Promise.all(jobs);
    for (const r of results.slice(1, 7) as { status: number }[]) expect(r.status).toBe(201);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(6);
    const second = await accrual.accrueLoan(loan.id, parseIsoDate('2026-06-30'), null);
    expect(second.records).toBe(0); // nothing left to accrue for this date
    const perPeriod = await ctx.db.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*)::bigint n FROM (SELECT installment_id, charge_type, period_end FROM accrual_records WHERE loan_id = ${loan.id}::uuid GROUP BY 1,2,3 HAVING COUNT(*) > 1) d`;
    expect(perPeriod[0].n).toBe(0n);
    expect((await ledgerIntegrity(ctx.db, loan.id)).unbalanced).toBe(0n);
    const recon = await ctx.http().get(`/api/v1/ledger/reconciliation?loanId=${loan.id}`).set(auth(ctx.tokens.auditor));
    expect(recon.body.loans.loansWithMismatches).toBe(0);
    expect(await loanAccountBalance(ctx.db, loan.id, 'CASH_BANK')).toBe(-2_600_000n + 450_000n);
  });

  it('registers the daily cron job, which accrues through yesterday when enabled', async () => {
    const registry = ctx.app.get(SchedulerRegistry);
    expect(registry.getCronJob('daily-interest-penalty-accrual')).toBeDefined();
    const svc = ctx.app.get(AccrualsService);
    const spy = jest.spyOn(svc, 'run').mockResolvedValue({ runId: 'x', recordsCreated: 0, totalPaise: 0n, errorCount: 0 } as never);
    const scheduler = ctx.app.get(AccrualScheduler);
    const prev = process.env.ACCRUAL_CRON_ENABLED;
    try {
      process.env.ACCRUAL_CRON_ENABLED = 'false';
      await scheduler.handleCron();
      expect(spy).not.toHaveBeenCalled();
      process.env.ACCRUAL_CRON_ENABLED = 'true';
      await scheduler.handleCron();
      expect(spy).toHaveBeenCalledWith(parseIsoDate('2026-06-29'), 'CRON');
    } finally {
      process.env.ACCRUAL_CRON_ENABLED = prev;
      spy.mockRestore();
    }
  });
});
