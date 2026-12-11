import { Injectable } from '@nestjs/common';
import { ClockService } from '../common/clock.service';
import { addDays, formatIsoDate } from '../common/dates';
import { PrismaService } from '../prisma/prisma.service';

/** Overdue = ACTIVE loan, due date before $1 (today), scheduled principal + interest not fully paid. */
const OVERDUE_SQL = `
  SELECT i.id AS installment_id, i.loan_id, l.loan_number, b.full_name AS borrower_name, b.id AS borrower_id, i.seq, i.due_date,
         ($1::date - i.due_date)::int AS dpd,
         (i.principal_paise - COALESCE(p.principal,0))::bigint AS unpaid_principal,
         (i.interest_paise - COALESCE(p.interest,0))::bigint AS unpaid_interest,
         (COALESCE(c.overdue,0) - COALESCE(p.overdue,0))::bigint AS overdue_interest_outstanding,
         (COALESCE(c.penalty,0) - COALESCE(p.penalty,0))::bigint AS penalty_outstanding
    FROM schedule_installments i
    JOIN loans l ON l.id = i.loan_id AND l.status = 'ACTIVE'
    JOIN borrowers b ON b.id = l.borrower_id
    LEFT JOIN (
      SELECT ra.installment_id,
             SUM(ra.amount_paise) FILTER (WHERE ra.component = 'PRINCIPAL') AS principal,
             SUM(ra.amount_paise) FILTER (WHERE ra.component = 'INTEREST') AS interest,
             SUM(ra.amount_paise) FILTER (WHERE ra.component = 'OVERDUE_INTEREST') AS overdue,
             SUM(ra.amount_paise) FILTER (WHERE ra.component = 'PENALTY') AS penalty
        FROM repayment_allocations ra
       WHERE NOT EXISTS (SELECT 1 FROM repayment_reversals rr WHERE rr.repayment_id = ra.repayment_id)
       GROUP BY ra.installment_id) p ON p.installment_id = i.id
    LEFT JOIN (
      SELECT installment_id,
             SUM(amount_paise) FILTER (WHERE charge_type = 'OVERDUE_INTEREST') AS overdue,
             SUM(amount_paise) FILTER (WHERE charge_type = 'PENALTY') AS penalty
        FROM accrual_records GROUP BY installment_id) c ON c.installment_id = i.id
   WHERE i.due_date < $1::date
     AND (i.principal_paise - COALESCE(p.principal,0)) + (i.interest_paise - COALESCE(p.interest,0)) > 0`;

/**
 * Read-only portfolio reporting. Every figure is computed in SQL from posted ledger entries and
 * immutable sub-ledger rows (allocations net of reversals, accrual records); nothing is cached.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: ClockService,
  ) {}

  async portfolioSummary() {
    const today = this.clock.today();
    const since = addDays(today, -29);
    const [statusRows, borrowers, ledger, collections, reversals, daily, overdue] = await Promise.all([
      this.prisma.$queryRaw<{ status: string; n: bigint; principal: bigint }[]>`
        SELECT status::text AS status, COUNT(*)::bigint AS n, COALESCE(SUM(principal_paise),0)::bigint AS principal FROM loans GROUP BY status`,
      this.prisma.borrower.count(),
      this.prisma.$queryRaw<{ code: string; balance: bigint }[]>`
        SELECT a.code, COALESCE(SUM(CASE WHEN e.direction = a.normal_balance::text::"EntryDirection" THEN e.amount_paise ELSE -e.amount_paise END),0)::bigint AS balance
          FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id GROUP BY a.code`,
      this.prisma.$queryRaw<{ n: bigint; total: bigint; recent: bigint; out_of_order: bigint }[]>`
        SELECT COUNT(*)::bigint AS n, COALESCE(SUM(amount_paise),0)::bigint AS total,
               COALESCE(SUM(amount_paise) FILTER (WHERE value_date >= ${since}::date),0)::bigint AS recent,
               COUNT(*) FILTER (WHERE out_of_order)::bigint AS out_of_order
          FROM repayments r WHERE NOT EXISTS (SELECT 1 FROM repayment_reversals rr WHERE rr.repayment_id = r.id)`,
      this.prisma.$queryRaw<{ n: bigint; total: bigint }[]>`
        SELECT COUNT(*)::bigint AS n, COALESCE(SUM(r.amount_paise),0)::bigint AS total
          FROM repayment_reversals rr JOIN repayments r ON r.id = rr.repayment_id`,
      this.prisma.$queryRaw<{ d: Date; total: bigint; n: bigint }[]>`
        SELECT value_date AS d, SUM(amount_paise)::bigint AS total, COUNT(*)::bigint AS n
          FROM repayments r
         WHERE value_date >= ${since}::date AND NOT EXISTS (SELECT 1 FROM repayment_reversals rr WHERE rr.repayment_id = r.id)
         GROUP BY value_date ORDER BY value_date`,
      this.overdueAggregate(today),
    ]);
    const byStatus = Object.fromEntries(['CREATED', 'ACTIVE', 'CLOSED'].map((s) => [s, Number(statusRows.find((r) => r.status === s)?.n ?? 0n)]));
    const bal = (code: string) => ledger.find((r) => r.code === code)?.balance ?? 0n;
    const series = [];
    for (let i = 0; i < 30; i++) {
      const d = formatIsoDate(addDays(since, i));
      const row = daily.find((r) => formatIsoDate(r.d) === d);
      series.push({ date: d, collectedPaise: row?.total ?? 0n, repayments: Number(row?.n ?? 0n) });
    }
    return {
      asOf: formatIsoDate(today),
      source: 'ledger_entries + sub-ledger (allocations net of reversals, accrual records)',
      borrowers,
      loans: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), ...byStatus },
      principalDisbursedPaise: statusRows.filter((r) => r.status !== 'CREATED').reduce((s, r) => s + r.principal, 0n),
      receivables: {
        principalPaise: bal('LOAN_PRINCIPAL_RECEIVABLE'),
        interestPaise: bal('INTEREST_RECEIVABLE'),
        penaltyPaise: bal('PENALTY_RECEIVABLE'),
        totalPaise: bal('LOAN_PRINCIPAL_RECEIVABLE') + bal('INTEREST_RECEIVABLE') + bal('PENALTY_RECEIVABLE'),
      },
      income: {
        contractualInterestPaise: bal('INTEREST_INCOME'),
        overdueInterestPaise: bal('OVERDUE_INTEREST_INCOME'),
        penaltyPaise: bal('PENALTY_INCOME'),
      },
      collections: {
        repayments: Number(collections[0].n),
        totalPaise: collections[0].total,
        last30DaysPaise: collections[0].recent,
        outOfOrderRepayments: Number(collections[0].out_of_order),
        reversedRepayments: Number(reversals[0].n),
        reversedPaise: reversals[0].total,
        daily: series,
      },
      overdue,
    };
  }

  private async overdueAggregate(today: Date) {
    const [row] = await this.prisma.$queryRawUnsafe<{ loans: bigint; installments: bigint; contractual: bigint; b1: bigint; b2: bigint; b3: bigint; b4: bigint }[]>(
      `WITH o AS (${OVERDUE_SQL})
      SELECT COUNT(DISTINCT loan_id)::bigint AS loans, COUNT(*)::bigint AS installments,
             COALESCE(SUM(unpaid_principal + unpaid_interest),0)::bigint AS contractual,
             COUNT(*) FILTER (WHERE dpd BETWEEN 1 AND 30)::bigint AS b1,
             COUNT(*) FILTER (WHERE dpd BETWEEN 31 AND 60)::bigint AS b2,
             COUNT(*) FILTER (WHERE dpd BETWEEN 61 AND 90)::bigint AS b3,
             COUNT(*) FILTER (WHERE dpd > 90)::bigint AS b4
        FROM o`,
      today,
    );
    return {
      loans: Number(row.loans),
      installments: Number(row.installments),
      contractualOverduePaise: row.contractual,
      buckets: { '1-30': Number(row.b1), '31-60': Number(row.b2), '61-90': Number(row.b3), '90+': Number(row.b4) },
    };
  }

  async overdueInstallments(q: { minDaysPastDue?: number; loanId?: string; skip: number; take: number }) {
    const today = this.clock.today();
    // Filters and pagination are bound parameters ($1 is today); no user input is concatenated into SQL.
    const filters: string[] = [];
    const params: unknown[] = [today];
    if (q.minDaysPastDue !== undefined) { params.push(q.minDaysPastDue); filters.push(`dpd >= $${params.length}`); }
    if (q.loanId) { params.push(q.loanId); filters.push(`loan_id = $${params.length}::uuid`); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    params.push(q.take, q.skip);
    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `WITH o AS (${OVERDUE_SQL}) SELECT *, COUNT(*) OVER()::bigint AS total_count FROM o ${where}
        ORDER BY dpd DESC, loan_number, seq LIMIT $${params.length - 1} OFFSET $${params.length}`,
      ...params,
    );
    return {
      asOf: formatIsoDate(today),
      total: Number((rows[0]?.total_count as bigint | undefined) ?? 0n),
      data: rows.map((r) => ({
        installmentId: r.installment_id,
        loanId: r.loan_id,
        loanNumber: r.loan_number,
        borrowerId: r.borrower_id,
        borrowerName: r.borrower_name,
        seq: r.seq,
        dueDate: formatIsoDate(r.due_date as Date),
        daysPastDue: r.dpd,
        unpaidPrincipalPaise: r.unpaid_principal,
        unpaidInterestPaise: r.unpaid_interest,
        overdueInterestOutstandingPaise: r.overdue_interest_outstanding,
        penaltyOutstandingPaise: r.penalty_outstanding,
        totalOverduePaise: (r.unpaid_principal as bigint) + (r.unpaid_interest as bigint) + (r.overdue_interest_outstanding as bigint) + (r.penalty_outstanding as bigint),
      })),
    };
  }
}
