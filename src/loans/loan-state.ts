import { DomainError } from '../common/errors';

export type LoanState = 'CREATED' | 'ACTIVE' | 'CLOSED';

/** Allowed lifecycle transitions. The same rule is enforced by the `loans_guard` DB trigger. */
const TRANSITIONS: Record<LoanState, readonly LoanState[]> = {
  CREATED: ['ACTIVE'],
  ACTIVE: ['CLOSED'],
  CLOSED: [],
};

export function canTransition(from: LoanState, to: LoanState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: LoanState, to: LoanState): void {
  if (!canTransition(from, to)) {
    throw new DomainError(409, 'INVALID_LOAN_TRANSITION', `Loan cannot move from ${from} to ${to}`);
  }
}
