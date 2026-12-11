import type { AccountCode } from './accounts';

export interface JournalLine {
  account: AccountCode;
  direction: 'DEBIT' | 'CREDIT';
  amountPaise: bigint;
  memo?: string;
}

export class UnbalancedJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnbalancedJournalError';
  }
}

/**
 * Application-level validation of a journal before it reaches the database
 * (the database re-checks balance at COMMIT via deferred constraint triggers).
 */
export function validateJournal(lines: JournalLine[]): { debits: bigint; credits: bigint } {
  if (lines.length < 2) throw new UnbalancedJournalError('A journal needs at least two entries');
  let debits = 0n;
  let credits = 0n;
  for (const l of lines) {
    if (typeof l.amountPaise !== 'bigint' || l.amountPaise <= 0n) {
      throw new UnbalancedJournalError(`Entry amount must be a positive bigint (got ${String(l.amountPaise)})`);
    }
    if (l.direction === 'DEBIT') debits += l.amountPaise;
    else if (l.direction === 'CREDIT') credits += l.amountPaise;
    else throw new UnbalancedJournalError(`Invalid direction ${String(l.direction)}`);
  }
  if (debits !== credits) throw new UnbalancedJournalError(`Debits ${debits} != credits ${credits}`);
  return { debits, credits };
}

/** Drops zero lines and merges lines with the same account+direction (keeps journals compact). */
export function compactJournal(lines: JournalLine[]): JournalLine[] {
  const map = new Map<string, JournalLine>();
  for (const l of lines) {
    if (l.amountPaise === 0n) continue;
    const key = `${l.account}|${l.direction}`;
    const existing = map.get(key);
    if (existing) existing.amountPaise += l.amountPaise;
    else map.set(key, { ...l });
  }
  return [...map.values()];
}
