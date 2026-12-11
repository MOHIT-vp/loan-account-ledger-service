import { createHash } from 'node:crypto';

export interface RepaymentFingerprintInput {
  loanId: string;
  amountPaise: bigint;
  eventId: string;
  occurredAt: Date;
  reference?: string | null;
}

/** SHA-256 over a canonical (fixed key order, normalised values) representation of the request. */
export function repaymentFingerprint(i: RepaymentFingerprintInput): string {
  const canonical = JSON.stringify([
    ['loanId', i.loanId.toLowerCase()],
    ['amountPaise', i.amountPaise.toString()],
    ['eventId', i.eventId],
    ['occurredAt', i.occurredAt.toISOString()],
    ['reference', i.reference ?? null],
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}
