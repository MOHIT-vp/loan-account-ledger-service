import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

export type Tx = Prisma.TransactionClient;

const RETRYABLE_PG_CODES = ['40001', '40P01']; // serialization_failure, deadlock_detected

export function isRetryableDbError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return true; // write conflict or deadlock, please retry
    const meta = JSON.stringify(err.meta ?? {});
    return RETRYABLE_PG_CODES.some((c) => meta.includes(c));
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    return RETRYABLE_PG_CODES.some((c) => err.message.includes(c)) || /deadlock detected|could not serialize/i.test(err.message);
  }
  return false;
}

/**
 * Runs `fn` in one PostgreSQL transaction (READ COMMITTED + explicit row locks).
 * Retryable failures (deadlock / serialization) roll back completely and are retried
 * with jittered back-off; nothing from a failed attempt is ever committed.
 */
export async function inTransaction<T>(prisma: PrismaService, fn: (tx: Tx) => Promise<T>, attempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 15_000,
        timeout: 60_000,
      });
    } catch (err) {
      lastErr = err;
      if (!isRetryableDbError(err) || attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 20 * attempt + Math.floor(Math.random() * 30)));
    }
  }
  throw lastErr;
}

/**
 * Locking protocol: every financial operation on a loan (disbursement, repayment, accrual)
 * first takes a row lock on that loan, BEFORE reading balances or allocations.
 * Only one loan is ever locked per transaction, so the protocol cannot deadlock.
 */
export async function lockLoan(tx: Tx, loanId: string): Promise<{ id: string; status: string } | null> {
  const rows = await tx.$queryRaw<{ id: string; status: string }[]>`
    SELECT id, status::text AS status FROM loans WHERE id = ${loanId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}
