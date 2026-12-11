/**
 * Independent ledger verification straight from PostgreSQL (no HTTP, no application services
 * other than the shared reconciliation SQL). Prints JSON; exits non-zero if anything fails.
 *   ts-node scripts/verify-ledger.ts --env .env.replay [--url <DATABASE_URL>] [--out reports/x.json]
 */
import { PrismaClient } from '@prisma/client';
import { writeFileSync } from 'node:fs';
import { toJsonSafe } from '../src/common/json';
import { ReconciliationService } from '../src/ledger/reconciliation.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { databaseName, loadEnvFile } from './env';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

export async function verifyLedger(url: string) {
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    const recon = new ReconciliationService(db as unknown as PrismaService);
    const trialBalance = await recon.trialBalance();
    const loans = await recon.loanReconciliation();
    const [sqlChecks] = await db.$queryRaw<
      {
        global_debits: bigint; global_credits: bigint; unbalanced_txns: bigint; txns_lt2: bigint; non_positive_entries: bigint;
        repayments_without_journal: bigint; repayments_alloc_mismatch: bigint; overlapping_accruals: bigint;
        duplicate_event_ids: bigint; negative_receivables: bigint;
        reversals_not_mirrored: bigint; reversals_of_unsupported_journals: bigint; repayment_reversals_without_journal: bigint;
        closed_loans_with_receivables: bigint;
      }[]
    >`
      SELECT
        (SELECT COALESCE(SUM(amount_paise),0) FROM ledger_entries WHERE direction='DEBIT')::bigint AS global_debits,
        (SELECT COALESCE(SUM(amount_paise),0) FROM ledger_entries WHERE direction='CREDIT')::bigint AS global_credits,
        (SELECT COUNT(*) FROM (SELECT transaction_id FROM ledger_entries GROUP BY transaction_id
            HAVING SUM(CASE WHEN direction='DEBIT' THEN amount_paise ELSE -amount_paise END) <> 0) x)::bigint AS unbalanced_txns,
        (SELECT COUNT(*) FROM ledger_transactions t WHERE (SELECT COUNT(*) FROM ledger_entries e WHERE e.transaction_id=t.id) < 2)::bigint AS txns_lt2,
        (SELECT COUNT(*) FROM ledger_entries WHERE amount_paise <= 0)::bigint AS non_positive_entries,
        (SELECT COUNT(*) FROM repayments r LEFT JOIN ledger_transactions t ON t.id=r.ledger_transaction_id WHERE t.id IS NULL OR t.type <> 'REPAYMENT')::bigint AS repayments_without_journal,
        (SELECT COUNT(*) FROM repayments r WHERE r.amount_paise <> (SELECT COALESCE(SUM(amount_paise),0) FROM repayment_allocations a WHERE a.repayment_id=r.id))::bigint AS repayments_alloc_mismatch,
        (SELECT COUNT(*) FROM accrual_records a JOIN accrual_records b ON a.installment_id=b.installment_id AND a.charge_type=b.charge_type AND a.id<b.id
            AND daterange(a.period_start,a.period_end,'[]') && daterange(b.period_start,b.period_end,'[]'))::bigint AS overlapping_accruals,
        (SELECT COUNT(*) FROM (SELECT external_event_id FROM repayments GROUP BY external_event_id HAVING COUNT(*)>1) d)::bigint AS duplicate_event_ids,
        (SELECT COUNT(*) FROM (SELECT e.loan_id, e.account_id FROM ledger_entries e JOIN ledger_accounts a ON a.id=e.account_id
            WHERE a.code IN ('LOAN_PRINCIPAL_RECEIVABLE','INTEREST_RECEIVABLE','PENALTY_RECEIVABLE')
            GROUP BY e.loan_id, e.account_id HAVING SUM(CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END) < 0) n)::bigint AS negative_receivables,
        (SELECT COUNT(*) FROM ledger_transactions r WHERE r.type='REVERSAL' AND EXISTS (
            SELECT e.account_id, e.direction::text, SUM(e.amount_paise) FROM ledger_entries e WHERE e.transaction_id = r.reverses_transaction_id
             GROUP BY 1, 2
            EXCEPT
            SELECT e.account_id, CASE e.direction WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, SUM(e.amount_paise) FROM ledger_entries e
             WHERE e.transaction_id = r.id GROUP BY 1, 2))::bigint AS reversals_not_mirrored,
        (SELECT COUNT(*) FROM ledger_transactions r JOIN ledger_transactions o ON o.id = r.reverses_transaction_id
          WHERE r.type='REVERSAL' AND o.loan_id IS NOT NULL AND o.type <> 'REPAYMENT')::bigint AS reversals_of_unsupported_journals,
        (SELECT COUNT(*) FROM ledger_transactions r JOIN ledger_transactions o ON o.id = r.reverses_transaction_id
          WHERE r.type='REVERSAL' AND o.type = 'REPAYMENT'
            AND NOT EXISTS (SELECT 1 FROM repayment_reversals rr WHERE rr.ledger_transaction_id = r.id))::bigint AS repayment_reversals_without_journal,
        (SELECT COUNT(*) FROM loans l WHERE l.status='CLOSED' AND EXISTS (
            SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e.account_id
             WHERE e.loan_id=l.id AND a.code IN ('LOAN_PRINCIPAL_RECEIVABLE','INTEREST_RECEIVABLE','PENALTY_RECEIVABLE')
             HAVING SUM(CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END) <> 0))::bigint AS closed_loans_with_receivables`;
    const pass =
      trialBalance.balanced &&
      sqlChecks.global_debits === sqlChecks.global_credits &&
      sqlChecks.unbalanced_txns === 0n && sqlChecks.txns_lt2 === 0n && sqlChecks.non_positive_entries === 0n &&
      sqlChecks.repayments_without_journal === 0n && sqlChecks.repayments_alloc_mismatch === 0n &&
      sqlChecks.overlapping_accruals === 0n && sqlChecks.duplicate_event_ids === 0n && sqlChecks.negative_receivables === 0n &&
      sqlChecks.reversals_not_mirrored === 0n && sqlChecks.reversals_of_unsupported_journals === 0n &&
      sqlChecks.repayment_reversals_without_journal === 0n && sqlChecks.closed_loans_with_receivables === 0n &&
      loans.loansWithMismatches === 0;
    return { database: databaseName(url), pass, sqlChecks, trialBalance, loans };
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  loadEnvFile(arg('--env') ?? '.env', true);
  const url = arg('--url') ?? process.env.DATABASE_URL!;
  verifyLedger(url)
    .then((r) => {
      const json = JSON.stringify(toJsonSafe(r), null, 2);
      const out = arg('--out');
      if (out) writeFileSync(out, json + '\n');
      console.log(json);
      if (!r.pass) process.exitCode = 2;
    })
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
