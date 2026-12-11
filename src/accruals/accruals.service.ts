import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ClockService } from '../common/clock.service';
import { addDays, daysBetween, formatIsoDate, maxDate } from '../common/dates';
import { DomainError } from '../common/errors';
import { inTransaction, lockLoan } from '../common/tx';
import { dailySimpleCharge } from '../finance/charges';
import { ACCOUNTS } from '../ledger/accounts';
import { compactJournal } from '../ledger/journal';
import { LedgerService } from '../ledger/ledger.service';
import { contractualDue, loadInstallmentState } from '../loans/installment-state';
import { PrismaService } from '../prisma/prisma.service';

export type AccrualTrigger = 'CRON' | 'API' | 'CLI';

interface PendingRecord {
  installmentId: string;
  chargeType: 'CONTRACTUAL_INTEREST' | 'OVERDUE_INTEREST' | 'PENALTY';
  periodStart: Date;
  periodEnd: Date;
  days: number;
  basePaise: bigint;
  rateBps: number;
  amountPaise: bigint;
}

export interface LoanAccrualResult {
  records: number;
  contractualPaise: bigint;
  overdueInterestPaise: bigint;
  penaltyPaise: bigint;
}

/**
 * Interest & penalty accrual (posting-date policy, catch-up of missed days).
 *
 * For every ACTIVE loan, under the loan row lock (same protocol as repayments):
 *  - CONTRACTUAL_INTEREST: an instalment's scheduled interest is recognised once its due date
 *    is <= asOf (unless already recognised at collection). Period [due, due].
 *  - OVERDUE_INTEREST: overdue principal x overdue rate x days/365, days from due+1 (no grace).
 *  - PENALTY: overdue contractual amount (principal + interest) x penalty rate x days/365,
 *    days from due + graceDays + 1.
 *  Each new period starts the day after the last accrued period for that instalment+charge,
 *  so repeated runs, restarts and concurrent runs never double-charge (also enforced by the
 *  GiST exclusion constraint and the unique (instalment, charge, period_end) index). Missed
 *  days are caught up in a single period using the overdue base at run time.
 */
@Injectable()
export class AccrualsService {
  private readonly logger = new Logger(AccrualsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly clock: ClockService,
  ) {}

  async run(asOf: Date, trigger: AccrualTrigger) {
    if (asOf.getTime() > this.clock.today().getTime()) {
      throw new DomainError(422, 'AS_OF_DATE_IN_FUTURE', 'Accrual date cannot be in the future');
    }
    const run = await this.prisma.accrualRun.create({ data: { asOfDate: asOf, trigger } });
    const loans = await this.prisma.loan.findMany({
      where: { status: 'ACTIVE', disbursementDate: { lt: asOf } },
      select: { id: true },
      orderBy: { loanNumber: 'asc' },
    });
    let records = 0;
    let total = 0n;
    let errors = 0;
    const totals = { contractualPaise: 0n, overdueInterestPaise: 0n, penaltyPaise: 0n };
    for (const { id } of loans) {
      try {
        const r = await this.accrueLoan(id, asOf, run.id);
        records += r.records;
        totals.contractualPaise += r.contractualPaise;
        totals.overdueInterestPaise += r.overdueInterestPaise;
        totals.penaltyPaise += r.penaltyPaise;
        total += r.contractualPaise + r.overdueInterestPaise + r.penaltyPaise;
      } catch (err) {
        errors++;
        this.logger.error(`accrual failed for loan ${id}: ${(err as Error).message}`);
      }
    }
    const finished = await this.prisma.accrualRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), loansScanned: loans.length, recordsCreated: records, totalPaise: total, errorCount: errors },
    });
    return { runId: run.id, asOfDate: formatIsoDate(asOf), trigger, loansScanned: loans.length, recordsCreated: records, errorCount: errors, ...totals, totalPaise: total, startedAt: finished.startedAt, finishedAt: finished.finishedAt };
  }

  async accrueLoan(loanId: string, asOf: Date, runId: string | null): Promise<LoanAccrualResult> {
    return inTransaction(this.prisma, async (tx) => {
      const empty: LoanAccrualResult = { records: 0, contractualPaise: 0n, overdueInterestPaise: 0n, penaltyPaise: 0n };
      const locked = await lockLoan(tx, loanId);
      if (!locked || locked.status !== 'ACTIVE') return empty;
      const loan = await tx.loan.findUniqueOrThrow({ where: { id: loanId } });
      const states = await loadInstallmentState(tx, loanId);
      const pending: PendingRecord[] = [];

      for (const s of states) {
        if (s.dueDate.getTime() > asOf.getTime()) break; // ordered by seq => by due date

        if (!s.contractualInterestRecognised && s.scheduledInterestPaise > 0n) {
          pending.push({ installmentId: s.id, chargeType: 'CONTRACTUAL_INTEREST', periodStart: s.dueDate, periodEnd: s.dueDate, days: 1, basePaise: s.scheduledPrincipalPaise, rateBps: loan.annualRateBps, amountPaise: s.scheduledInterestPaise });
        }

        const due = contractualDue(s);
        if (s.dueDate.getTime() >= asOf.getTime() || due <= 0n) continue; // not overdue / settled

        const overduePrincipal = s.scheduledPrincipalPaise - s.paidPrincipalPaise;
        const oiStart = s.lastOverdueInterestEnd ? addDays(s.lastOverdueInterestEnd, 1) : addDays(s.dueDate, 1);
        if (overduePrincipal > 0n && oiStart.getTime() <= asOf.getTime()) {
          const days = daysBetween(oiStart, asOf) + 1;
          const amount = dailySimpleCharge(overduePrincipal, loan.overdueInterestRateBps, days);
          if (amount > 0n) pending.push({ installmentId: s.id, chargeType: 'OVERDUE_INTEREST', periodStart: oiStart, periodEnd: asOf, days, basePaise: overduePrincipal, rateBps: loan.overdueInterestRateBps, amountPaise: amount });
        }

        const graceEnd = addDays(s.dueDate, loan.graceDays);
        const penStart = s.lastPenaltyEnd ? maxDate(addDays(s.lastPenaltyEnd, 1), addDays(graceEnd, 1)) : addDays(graceEnd, 1);
        if (penStart.getTime() <= asOf.getTime()) {
          const days = daysBetween(penStart, asOf) + 1;
          const amount = dailySimpleCharge(due, loan.penaltyRateBps, days);
          if (amount > 0n) pending.push({ installmentId: s.id, chargeType: 'PENALTY', periodStart: penStart, periodEnd: asOf, days, basePaise: due, rateBps: loan.penaltyRateBps, amountPaise: amount });
        }
      }
      if (pending.length === 0) return empty;

      const sum = (t: PendingRecord['chargeType']) => pending.filter((p) => p.chargeType === t).reduce((a, p) => a + p.amountPaise, 0n);
      const contractual = sum('CONTRACTUAL_INTEREST');
      const overdue = sum('OVERDUE_INTEREST');
      const penalty = sum('PENALTY');
      const journal = await this.ledger.post(tx, {
        type: 'ACCRUAL',
        loanId,
        valueDate: asOf,
        description: `Accrual as of ${formatIsoDate(asOf)} for ${loan.loanNumber}`,
        createdById: null,
        lines: compactJournal([
          { account: ACCOUNTS.INTEREST_RECEIVABLE, direction: 'DEBIT', amountPaise: contractual + overdue, memo: 'contractual + overdue interest' },
          { account: ACCOUNTS.INTEREST_INCOME, direction: 'CREDIT', amountPaise: contractual, memo: 'contractual interest (scheduled)' },
          { account: ACCOUNTS.OVERDUE_INTEREST_INCOME, direction: 'CREDIT', amountPaise: overdue, memo: 'additional overdue interest' },
          { account: ACCOUNTS.PENALTY_RECEIVABLE, direction: 'DEBIT', amountPaise: penalty },
          { account: ACCOUNTS.PENALTY_INCOME, direction: 'CREDIT', amountPaise: penalty },
        ]),
      });
      await tx.accrualRecord.createMany({ data: pending.map((p) => ({ ...p, loanId, ledgerTransactionId: journal.id, accrualRunId: runId })) });
      await this.audit.record(tx, {
        action: 'CHARGES_ACCRUED',
        entityType: 'Loan',
        entityId: loanId,
        actor: { id: null, role: 'SYSTEM' },
        after: { asOfDate: formatIsoDate(asOf), ledgerTransactionId: journal.id, contractualPaise: contractual, overdueInterestPaise: overdue, penaltyPaise: penalty, records: pending.length },
      });
      return { records: pending.length, contractualPaise: contractual, overdueInterestPaise: overdue, penaltyPaise: penalty };
    });
  }
}
