import type { InstallmentOutstanding } from '../finance/allocation';
import type { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../common/tx';

/**
 * Per-instalment state derived from immutable records (schedule + allocations + accruals).
 * Allocations of a reversed repayment no longer count as paid (the reversal row marks them).
 * Nothing here is a stored mutable balance; it is recomputed on every read under the loan lock.
 */
export interface InstallmentState {
  id: string;
  seq: number;
  dueDate: Date;
  scheduledPrincipalPaise: bigint;
  scheduledInterestPaise: bigint;
  paidPrincipalPaise: bigint;
  paidInterestPaise: bigint;
  paidOverdueInterestPaise: bigint;
  paidPenaltyPaise: bigint;
  accruedOverdueInterestPaise: bigint;
  accruedPenaltyPaise: bigint;
  contractualInterestRecognised: boolean;
  lastOverdueInterestEnd: Date | null;
  lastPenaltyEnd: Date | null;
}

interface Row {
  id: string;
  seq: number;
  due_date: Date;
  principal_paise: bigint;
  interest_paise: bigint;
  paid_principal: bigint;
  paid_interest: bigint;
  paid_overdue: bigint;
  paid_penalty: bigint;
  accr_overdue: bigint;
  accr_penalty: bigint;
  contractual_recognised: boolean;
  last_overdue_end: Date | null;
  last_penalty_end: Date | null;
}

export async function loadInstallmentState(db: Tx | PrismaService, loanId: string): Promise<InstallmentState[]> {
  const rows = await db.$queryRaw<Row[]>`
    WITH a AS (
      SELECT ra.installment_id,
             COALESCE(SUM(ra.amount_paise) FILTER (WHERE ra.component = 'PRINCIPAL'), 0)::bigint AS paid_principal,
             COALESCE(SUM(ra.amount_paise) FILTER (WHERE ra.component = 'INTEREST'), 0)::bigint AS paid_interest,
             COALESCE(SUM(ra.amount_paise) FILTER (WHERE ra.component = 'OVERDUE_INTEREST'), 0)::bigint AS paid_overdue,
             COALESCE(SUM(ra.amount_paise) FILTER (WHERE ra.component = 'PENALTY'), 0)::bigint AS paid_penalty
        FROM repayment_allocations ra
        JOIN schedule_installments si ON si.id = ra.installment_id
       WHERE si.loan_id = ${loanId}::uuid
         AND NOT EXISTS (SELECT 1 FROM repayment_reversals rr WHERE rr.repayment_id = ra.repayment_id)
       GROUP BY ra.installment_id),
    c AS (
      SELECT installment_id,
             COALESCE(SUM(amount_paise) FILTER (WHERE charge_type = 'OVERDUE_INTEREST'), 0)::bigint AS accr_overdue,
             COALESCE(SUM(amount_paise) FILTER (WHERE charge_type = 'PENALTY'), 0)::bigint AS accr_penalty,
             BOOL_OR(charge_type = 'CONTRACTUAL_INTEREST') AS contractual_recognised,
             MAX(period_end) FILTER (WHERE charge_type = 'OVERDUE_INTEREST') AS last_overdue_end,
             MAX(period_end) FILTER (WHERE charge_type = 'PENALTY') AS last_penalty_end
        FROM accrual_records
       WHERE loan_id = ${loanId}::uuid
       GROUP BY installment_id)
    SELECT i.id, i.seq, i.due_date, i.principal_paise, i.interest_paise,
           COALESCE(a.paid_principal, 0)::bigint AS paid_principal,
           COALESCE(a.paid_interest, 0)::bigint AS paid_interest,
           COALESCE(a.paid_overdue, 0)::bigint AS paid_overdue,
           COALESCE(a.paid_penalty, 0)::bigint AS paid_penalty,
           COALESCE(c.accr_overdue, 0)::bigint AS accr_overdue,
           COALESCE(c.accr_penalty, 0)::bigint AS accr_penalty,
           COALESCE(c.contractual_recognised, false) AS contractual_recognised,
           c.last_overdue_end, c.last_penalty_end
      FROM schedule_installments i
      LEFT JOIN a ON a.installment_id = i.id
      LEFT JOIN c ON c.installment_id = i.id
     WHERE i.loan_id = ${loanId}::uuid
     ORDER BY i.seq`;
  return rows.map((r) => ({
    id: r.id,
    seq: r.seq,
    dueDate: r.due_date,
    scheduledPrincipalPaise: r.principal_paise,
    scheduledInterestPaise: r.interest_paise,
    paidPrincipalPaise: r.paid_principal,
    paidInterestPaise: r.paid_interest,
    paidOverdueInterestPaise: r.paid_overdue,
    paidPenaltyPaise: r.paid_penalty,
    accruedOverdueInterestPaise: r.accr_overdue,
    accruedPenaltyPaise: r.accr_penalty,
    contractualInterestRecognised: r.contractual_recognised,
    lastOverdueInterestEnd: r.last_overdue_end,
    lastPenaltyEnd: r.last_penalty_end,
  }));
}

export function toOutstanding(s: InstallmentState): InstallmentOutstanding {
  return {
    installmentId: s.id,
    seq: s.seq,
    dueDate: s.dueDate,
    penaltyPaise: s.accruedPenaltyPaise - s.paidPenaltyPaise,
    overdueInterestPaise: s.accruedOverdueInterestPaise - s.paidOverdueInterestPaise,
    interestPaise: s.scheduledInterestPaise - s.paidInterestPaise,
    principalPaise: s.scheduledPrincipalPaise - s.paidPrincipalPaise,
  };
}

/** Unpaid scheduled principal + contractual interest (what makes an instalment "overdue"). */
export function contractualDue(s: InstallmentState): bigint {
  return s.scheduledPrincipalPaise - s.paidPrincipalPaise + (s.scheduledInterestPaise - s.paidInterestPaise);
}

export function isFullySettled(s: InstallmentState): boolean {
  const o = toOutstanding(s);
  return o.principalPaise === 0n && o.interestPaise === 0n && o.overdueInterestPaise === 0n && o.penaltyPaise === 0n;
}
