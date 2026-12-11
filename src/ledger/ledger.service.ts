import { Injectable, OnModuleInit } from '@nestjs/common';
import { LedgerTransactionType } from '@prisma/client';
import { DomainError } from '../common/errors';
import { currentContext } from '../common/request-context';
import type { Tx } from '../common/tx';
import { PrismaService } from '../prisma/prisma.service';
import { ACCOUNTS, AccountCode, CHART_OF_ACCOUNTS } from './accounts';
import { JournalLine, validateJournal } from './journal';

export interface PostJournalInput {
  type: LedgerTransactionType;
  loanId: string | null;
  valueDate: Date;
  description: string;
  lines: JournalLine[];
  createdById?: string | null;
  reversesTransactionId?: string;
}

export interface LoanLedgerBalances {
  principalPaise: bigint;
  interestReceivablePaise: bigint;
  penaltyReceivablePaise: bigint;
}

@Injectable()
export class LedgerService implements OnModuleInit {
  private accountIds = new Map<AccountCode, string>();

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    await this.loadAccounts();
  }

  /** Ensures the chart of accounts exists (idempotent upsert) and caches the ids. */
  async loadAccounts(): Promise<void> {
    for (const a of CHART_OF_ACCOUNTS) {
      const row = await this.prisma.ledgerAccount.upsert({
        where: { code: a.code },
        update: {},
        create: { code: a.code, name: a.name, type: a.type, normalBalance: a.normalBalance },
      });
      this.accountIds.set(a.code, row.id);
    }
  }

  accountId(code: AccountCode): string {
    const id = this.accountIds.get(code);
    if (!id) throw new Error(`Ledger account ${code} is not loaded`);
    return id;
  }

  /**
   * Posts one balanced journal transaction inside the caller's DB transaction.
   * Validation happens here first; PostgreSQL re-verifies at COMMIT (deferred trigger), so an
   * unbalanced journal can never be committed even if application code were wrong.
   */
  async post(tx: Tx, input: PostJournalInput): Promise<{ id: string }> {
    validateJournal(input.lines);
    const ctx = currentContext();
    const txn = await tx.ledgerTransaction.create({
      data: {
        type: input.type,
        loanId: input.loanId,
        valueDate: input.valueDate,
        description: input.description.slice(0, 300),
        createdById: input.createdById ?? ctx?.user?.id ?? null,
        requestId: ctx?.requestId ?? null,
        reversesTransactionId: input.reversesTransactionId ?? null,
      },
      select: { id: true },
    });
    await tx.ledgerEntry.createMany({
      data: input.lines.map((l) => ({
        transactionId: txn.id,
        accountId: this.accountId(l.account),
        loanId: input.loanId,
        direction: l.direction,
        amountPaise: l.amountPaise,
        memo: l.memo?.slice(0, 200) ?? null,
      })),
    });
    return txn;
  }

  /**
   * Corrections never edit posted entries: a REVERSAL transaction posts the mirror image
   * (every debit becomes a credit and vice versa). A transaction can be reversed only once.
   */
  async reverse(
    tx: Tx,
    transactionId: string,
    reason: string,
    valueDate: Date,
    options: { viaRepaymentReversal?: boolean } = {},
  ): Promise<{ id: string }> {
    const original = await tx.ledgerTransaction.findUnique({ where: { id: transactionId }, include: { entries: { include: { account: true } } } });
    if (!original) throw new DomainError(404, 'LEDGER_TRANSACTION_NOT_FOUND', `Ledger transaction ${transactionId} not found`);
    if (original.type === 'REVERSAL') throw new DomainError(409, 'CANNOT_REVERSE_REVERSAL', 'A reversal cannot itself be reversed');
    // Loan journals have sub-ledger counterparts (allocations, accrual records, lifecycle). Reversing
    // them here alone would desynchronise the sub-ledger, so only the repayment-reversal workflow may
    // reverse a REPAYMENT journal and other loan journals are not reversible (also enforced in SQL).
    if (original.loanId && !(original.type === 'REPAYMENT' && options.viaRepaymentReversal)) {
      throw new DomainError(409, 'REVERSAL_NOT_SUPPORTED', `${original.type} journals of a loan cannot be reversed directly; use the repayment reversal workflow`);
    }
    if (original.loanId) {
      await tx.$queryRaw`SELECT id FROM loans WHERE id = ${original.loanId}::uuid FOR UPDATE`;
    }
    return this.post(tx, {
      type: 'REVERSAL',
      loanId: original.loanId,
      valueDate,
      description: `Reversal of ${original.id}: ${reason}`,
      reversesTransactionId: original.id,
      lines: original.entries.map((e) => ({
        account: e.account.code as AccountCode,
        direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
        amountPaise: e.amountPaise,
        memo: `reversal of entry ${e.id}`,
      })),
    });
  }

  /** Loan balances derived purely from ledger entries (debit-normal asset accounts). */
  async loanBalances(db: Tx | PrismaService, loanId: string): Promise<LoanLedgerBalances> {
    const rows = await db.$queryRaw<{ code: string; balance: bigint }[]>`
      SELECT a.code,
             COALESCE(SUM(CASE WHEN e.direction = 'DEBIT' THEN e.amount_paise ELSE -e.amount_paise END), 0)::bigint AS balance
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
       WHERE e.loan_id = ${loanId}::uuid
       GROUP BY a.code`;
    const get = (code: string) => rows.find((r) => r.code === code)?.balance ?? 0n;
    return {
      principalPaise: get(ACCOUNTS.PRINCIPAL_RECEIVABLE),
      interestReceivablePaise: get(ACCOUNTS.INTEREST_RECEIVABLE),
      penaltyReceivablePaise: get(ACCOUNTS.PENALTY_RECEIVABLE),
    };
  }
}
