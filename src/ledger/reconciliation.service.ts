import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: string;
  normalBalance: string;
  debitsPaise: bigint;
  creditsPaise: bigint;
  balancePaise: bigint; // in the account's normal direction
}

interface LoanReconRow {
  loan_id: string;
  loan_number: string;
  status: string;
  principal_paise: bigint;
  schedule_principal: bigint;
  disbursed_cash: bigint;
  ledger_principal: bigint;
  ledger_interest: bigint;
  ledger_penalty: bigint;
  ledger_cash_in: bigint;
  ledger_interest_income: bigint;
  ledger_overdue_income: bigint;
  ledger_penalty_income: bigint;
  repaid: bigint;
  allocated: bigint;
  alloc_principal: bigint;
  alloc_interest: bigint;
  alloc_overdue: bigint;
  alloc_penalty: bigint;
  accr_contractual: bigint;
  accr_overdue: bigint;
  accr_penalty: bigint;
  reversed_amount: bigint;
  reversal_cash: bigint;
}

/** Independent reconciliation of ledger records against the operational sub-ledgers. */
@Injectable()
export class ReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  async trialBalance() {
    const rows = await this.prisma.$queryRaw<
      { code: string; name: string; type: string; normal_balance: string; debits: bigint; credits: bigint }[]
    >`
      SELECT a.code, a.name, a.type::text AS type, a.normal_balance::text AS normal_balance,
             COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction = 'DEBIT'), 0)::bigint AS debits,
             COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction = 'CREDIT'), 0)::bigint AS credits
        FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.id ORDER BY a.code`;
    const accounts: TrialBalanceRow[] = rows.map((r) => ({
      code: r.code,
      name: r.name,
      type: r.type,
      normalBalance: r.normal_balance,
      debitsPaise: r.debits,
      creditsPaise: r.credits,
      balancePaise: r.normal_balance === 'DEBIT' ? r.debits - r.credits : r.credits - r.debits,
    }));
    const totalDebits = accounts.reduce((s, a) => s + a.debitsPaise, 0n);
    const totalCredits = accounts.reduce((s, a) => s + a.creditsPaise, 0n);
    const [integrity] = await this.prisma.$queryRaw<{ txns: bigint; entries: bigint; unbalanced: bigint; underfilled: bigint }[]>`
      WITH t AS (
        SELECT lt.id,
               COUNT(e.id) AS n,
               COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction = 'DEBIT'), 0) AS d,
               COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction = 'CREDIT'), 0) AS c
          FROM ledger_transactions lt LEFT JOIN ledger_entries e ON e.transaction_id = lt.id
         GROUP BY lt.id)
      SELECT COUNT(*)::bigint AS txns,
             COALESCE(SUM(n), 0)::bigint AS entries,
             COUNT(*) FILTER (WHERE d <> c)::bigint AS unbalanced,
             COUNT(*) FILTER (WHERE n < 2)::bigint AS underfilled
        FROM t`;
    return {
      accounts,
      totalDebitsPaise: totalDebits,
      totalCreditsPaise: totalCredits,
      differencePaise: totalDebits - totalCredits,
      balanced: totalDebits === totalCredits && integrity.unbalanced === 0n && integrity.underfilled === 0n,
      journalTransactionCount: Number(integrity.txns),
      ledgerEntryCount: Number(integrity.entries),
      unbalancedTransactionCount: Number(integrity.unbalanced),
      transactionsWithFewerThanTwoEntries: Number(integrity.underfilled),
    };
  }

  async loanReconciliation(loanId?: string) {
    const rows = await this.prisma.$queryRawUnsafe<LoanReconRow[]>(
      `
      WITH le AS (
        SELECT e.loan_id,
          SUM(CASE WHEN a.code='LOAN_PRINCIPAL_RECEIVABLE' THEN (CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS principal,
          SUM(CASE WHEN a.code='INTEREST_RECEIVABLE' THEN (CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS interest,
          SUM(CASE WHEN a.code='PENALTY_RECEIVABLE' THEN (CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS penalty,
          SUM(CASE WHEN a.code='CASH_BANK' THEN (CASE WHEN e.direction='DEBIT' THEN e.amount_paise
                   WHEN t.type <> 'DISBURSEMENT' THEN -e.amount_paise ELSE 0 END) ELSE 0 END) AS cash_in,
          SUM(CASE WHEN a.code='CASH_BANK' AND e.direction='CREDIT' AND t.type = 'DISBURSEMENT' THEN e.amount_paise ELSE 0 END) AS cash_out,
          SUM(CASE WHEN a.code='INTEREST_INCOME' THEN (CASE WHEN e.direction='CREDIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS interest_income,
          SUM(CASE WHEN a.code='OVERDUE_INTEREST_INCOME' THEN (CASE WHEN e.direction='CREDIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS overdue_income,
          SUM(CASE WHEN a.code='PENALTY_INCOME' THEN (CASE WHEN e.direction='CREDIT' THEN e.amount_paise ELSE -e.amount_paise END) ELSE 0 END) AS penalty_income
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
        JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE e.loan_id IS NOT NULL GROUP BY e.loan_id),
      rv AS (SELECT repayment_id FROM repayment_reversals),
      rp AS (SELECT loan_id, SUM(amount_paise) AS repaid FROM repayments WHERE id NOT IN (SELECT repayment_id FROM rv) GROUP BY loan_id),
      rvj AS (
        SELECT rr.loan_id, COUNT(*) AS n,
               SUM(r.amount_paise) AS reversed_amount,
               SUM((SELECT SUM(e.amount_paise) FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
                     WHERE e.transaction_id = rr.ledger_transaction_id AND a.code = 'CASH_BANK' AND e.direction = 'CREDIT')) AS reversal_cash
          FROM repayment_reversals rr JOIN repayments r ON r.id = rr.repayment_id GROUP BY rr.loan_id),
      al AS (
        SELECT r.loan_id,
          SUM(ra.amount_paise) AS allocated,
          SUM(ra.amount_paise) FILTER (WHERE ra.component='PRINCIPAL') AS p,
          SUM(ra.amount_paise) FILTER (WHERE ra.component='INTEREST') AS i,
          SUM(ra.amount_paise) FILTER (WHERE ra.component='OVERDUE_INTEREST') AS o,
          SUM(ra.amount_paise) FILTER (WHERE ra.component='PENALTY') AS pen
        FROM repayment_allocations ra JOIN repayments r ON r.id = ra.repayment_id
        WHERE r.id NOT IN (SELECT repayment_id FROM rv) GROUP BY r.loan_id),
      ac AS (
        SELECT loan_id,
          SUM(amount_paise) FILTER (WHERE charge_type='CONTRACTUAL_INTEREST') AS c,
          SUM(amount_paise) FILTER (WHERE charge_type='OVERDUE_INTEREST') AS o,
          SUM(amount_paise) FILTER (WHERE charge_type='PENALTY') AS p
        FROM accrual_records GROUP BY loan_id),
      sc AS (SELECT loan_id, SUM(principal_paise) AS principal FROM schedule_installments GROUP BY loan_id)
      SELECT l.id AS loan_id, l.loan_number, l.status::text AS status, l.principal_paise,
        COALESCE(sc.principal,0)::bigint AS schedule_principal,
        COALESCE(le.cash_out,0)::bigint AS disbursed_cash,
        COALESCE(le.principal,0)::bigint AS ledger_principal,
        COALESCE(le.interest,0)::bigint AS ledger_interest,
        COALESCE(le.penalty,0)::bigint AS ledger_penalty,
        COALESCE(le.cash_in,0)::bigint AS ledger_cash_in,
        COALESCE(le.interest_income,0)::bigint AS ledger_interest_income,
        COALESCE(le.overdue_income,0)::bigint AS ledger_overdue_income,
        COALESCE(le.penalty_income,0)::bigint AS ledger_penalty_income,
        COALESCE(rp.repaid,0)::bigint AS repaid,
        COALESCE(al.allocated,0)::bigint AS allocated,
        COALESCE(al.p,0)::bigint AS alloc_principal,
        COALESCE(al.i,0)::bigint AS alloc_interest,
        COALESCE(al.o,0)::bigint AS alloc_overdue,
        COALESCE(al.pen,0)::bigint AS alloc_penalty,
        COALESCE(ac.c,0)::bigint AS accr_contractual,
        COALESCE(ac.o,0)::bigint AS accr_overdue,
        COALESCE(ac.p,0)::bigint AS accr_penalty,
        COALESCE(rvj.reversed_amount,0)::bigint AS reversed_amount,
        COALESCE(rvj.reversal_cash,0)::bigint AS reversal_cash
      FROM loans l
      LEFT JOIN le ON le.loan_id = l.id LEFT JOIN rp ON rp.loan_id = l.id LEFT JOIN al ON al.loan_id = l.id
      LEFT JOIN ac ON ac.loan_id = l.id LEFT JOIN sc ON sc.loan_id = l.id LEFT JOIN rvj ON rvj.loan_id = l.id
      WHERE l.status <> 'CREATED' ${loanId ? 'AND l.id = $1::uuid' : ''}
      ORDER BY l.loan_number`,
      ...(loanId ? [loanId] : []),
    );

    const mismatches: { loanId: string; loanNumber: string; check: string; expected: string; actual: string }[] = [];
    const check = (r: LoanReconRow, name: string, expected: bigint, actual: bigint) => {
      if (expected !== actual) mismatches.push({ loanId: r.loan_id, loanNumber: r.loan_number, check: name, expected: expected.toString(), actual: actual.toString() });
    };
    for (const r of rows) {
      check(r, 'schedule principal = loan principal', r.principal_paise, r.schedule_principal);
      check(r, 'disbursement cash = loan principal', r.principal_paise, r.disbursed_cash);
      check(r, 'ledger principal = principal - principal allocations', r.principal_paise - r.alloc_principal, r.ledger_principal);
      check(r, 'ledger interest receivable = interest accruals - interest allocations', r.accr_contractual + r.accr_overdue - r.alloc_interest - r.alloc_overdue, r.ledger_interest);
      check(r, 'ledger penalty receivable = penalty accruals - penalty allocations', r.accr_penalty - r.alloc_penalty, r.ledger_penalty);
      check(r, 'net ledger cash receipts = non-reversed repayments', r.repaid, r.ledger_cash_in);
      check(r, 'reversal journals refund exactly the reversed repayments', r.reversed_amount, r.reversal_cash);
      check(r, 'allocations = repayments', r.repaid, r.allocated);
      check(r, 'contractual interest income = contractual accruals', r.accr_contractual, r.ledger_interest_income);
      check(r, 'overdue interest income = overdue accruals', r.accr_overdue, r.ledger_overdue_income);
      check(r, 'penalty income = penalty accruals', r.accr_penalty, r.ledger_penalty_income);
      if (r.ledger_principal < 0n || r.ledger_interest < 0n || r.ledger_penalty < 0n) {
        mismatches.push({ loanId: r.loan_id, loanNumber: r.loan_number, check: 'no negative receivable', expected: '>= 0', actual: `${r.ledger_principal}/${r.ledger_interest}/${r.ledger_penalty}` });
      }
      if (r.status === 'CLOSED') check(r, 'closed loan has zero receivables', 0n, r.ledger_principal + r.ledger_interest + r.ledger_penalty);
    }
    const mismatchedLoans = new Set(mismatches.map((m) => m.loanId));
    return {
      loansChecked: rows.length,
      loansReconciled: rows.length - mismatchedLoans.size,
      loansWithMismatches: mismatchedLoans.size,
      checksPerLoan: '12 (plus a zero-balance check for CLOSED loans)',
      mismatches: mismatches.slice(0, 100),
      totals: {
        principalDisbursedPaise: rows.reduce((s, r) => s + r.principal_paise, 0n),
        repaidPaise: rows.reduce((s, r) => s + r.repaid, 0n),
        reversedRepaymentsPaise: rows.reduce((s, r) => s + r.reversed_amount, 0n),
        principalCollectedPaise: rows.reduce((s, r) => s + r.alloc_principal, 0n),
        contractualInterestCollectedPaise: rows.reduce((s, r) => s + r.alloc_interest, 0n),
        overdueInterestCollectedPaise: rows.reduce((s, r) => s + r.alloc_overdue, 0n),
        penaltyCollectedPaise: rows.reduce((s, r) => s + r.alloc_penalty, 0n),
        contractualInterestRecognisedPaise: rows.reduce((s, r) => s + r.accr_contractual, 0n),
        overdueInterestAccruedPaise: rows.reduce((s, r) => s + r.accr_overdue, 0n),
        penaltyAccruedPaise: rows.reduce((s, r) => s + r.accr_penalty, 0n),
        principalOutstandingPaise: rows.reduce((s, r) => s + r.ledger_principal, 0n),
        interestReceivablePaise: rows.reduce((s, r) => s + r.ledger_interest, 0n),
        penaltyReceivablePaise: rows.reduce((s, r) => s + r.ledger_penalty, 0n),
      },
    };
  }
}
