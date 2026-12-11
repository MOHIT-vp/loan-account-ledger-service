export type Role = 'LOAN_OFFICER' | 'MANAGER' | 'AUDITOR';
export interface User { id: string; email: string; role: Role; fullName?: string }
export type LoanStatus = 'CREATED' | 'ACTIVE' | 'CLOSED';

export interface Borrower { id: string; borrowerCode: string; fullName: string; phone: string; email?: string | null; city?: string | null; groupName?: string | null; createdAt: string }
export interface Product { id: string; code: string; name: string; interestMethod: 'FLAT' | 'REDUCING_BALANCE'; frequency: 'WEEKLY' | 'MONTHLY'; annualRateBps: number; minTerm: number; maxTerm: number; minPrincipalPaise: string; maxPrincipalPaise: string; overdueInterestRateBps: number; penaltyRateBps: number; graceDays: number }
export interface Loan {
  id: string; loanNumber: string; borrowerId: string; productId: string; status: LoanStatus; principalPaise: string; interestMethod: string; frequency: string;
  annualRateBps: number; termCount: number; overdueInterestRateBps: number; penaltyRateBps: number; graceDays: number; createdAt: string;
  disbursementDate: string | null; closedAt: string | null; borrower?: { fullName: string; borrowerCode: string }; product?: { code: string; name: string };
}
export interface Installment {
  id: string; seq: number; dueDate: string; principalPaise: string; interestPaise: string; totalPaise: string; paidPrincipalPaise: string; paidInterestPaise: string;
  overdueInterestAccruedPaise: string; overdueInterestPaidPaise: string; penaltyAccruedPaise: string; penaltyPaidPaise: string; outstandingPaise: string;
  status: 'PAID' | 'OVERDUE' | 'DUE' | 'PARTIALLY_PREPAID' | 'UPCOMING';
}
export interface Schedule { loanId: string; status: LoanStatus; preview: boolean; note?: string; installments: Installment[]; totals: { principalPaise: string; interestPaise: string; totalPaise: string } }
export interface Balance {
  loanId: string; loanNumber: string; status: LoanStatus; principalOutstandingPaise: string; interestReceivablePaise: string; penaltyReceivablePaise: string;
  totalReceivablePaise: string; contractualInterestNotYetRecognisedPaise: string; payoffAmountPaise: string; overdueInstallments: number; overdueContractualPaise: string; asOf: string;
}
export interface Reversal { id: string; reason: string; reversedAt: string; reversedById: string; ledgerTransactionId: string; reopenedLoan: boolean }
export interface Repayment {
  id: string; loanId: string; externalEventId: string; idempotencyKey: string; amountPaise: string; occurredAt: string; receivedAt: string; valueDate: string;
  outOfOrder: boolean; reference: string | null; ledgerTransactionId: string; reversal: Reversal | null; loan?: { loanNumber: string };
  allocations?: { id: string; component: string; amountPaise: string; installment: { seq: number } }[];
}
export interface Entry { id: string; direction: 'DEBIT' | 'CREDIT'; amountPaise: string; memo: string | null; account: { code: string; name?: string } }
export interface Journal { id: string; type: string; loanId: string | null; valueDate: string; postedAt: string; description: string; reversesTransactionId: string | null; requestId: string | null; entries: Entry[] }
export interface TrialBalance {
  accounts: { code: string; name: string; type: string; normalBalance: string; debitsPaise: string; creditsPaise: string; balancePaise: string }[];
  totalDebitsPaise: string; totalCreditsPaise: string; differencePaise: string; balanced: boolean; journalTransactionCount: number; ledgerEntryCount: number; unbalancedTransactionCount: number;
}
export interface Reconciliation {
  trialBalance: TrialBalance; reconciled: boolean;
  loans: { loansChecked: number; loansReconciled: number; loansWithMismatches: number; checksPerLoan: string; mismatches: { loanNumber: string; check: string; expected: string; actual: string }[]; totals: Record<string, string> };
}
export interface AuditLog { id: string; actorId: string | null; actorRole: string; action: string; entityType: string; entityId: string; before: unknown; after: unknown; requestId: string | null; createdAt: string }
export interface Overdue {
  installmentId: string; loanId: string; loanNumber: string; borrowerName: string; seq: number; dueDate: string; daysPastDue: number;
  unpaidPrincipalPaise: string; unpaidInterestPaise: string; overdueInterestOutstandingPaise: string; penaltyOutstandingPaise: string; totalOverduePaise: string;
}
export interface Summary {
  asOf: string; borrowers: number; loans: { total: number; CREATED: number; ACTIVE: number; CLOSED: number }; principalDisbursedPaise: string;
  receivables: { principalPaise: string; interestPaise: string; penaltyPaise: string; totalPaise: string };
  income: { contractualInterestPaise: string; overdueInterestPaise: string; penaltyPaise: string };
  collections: { repayments: number; totalPaise: string; last30DaysPaise: string; outOfOrderRepayments: number; reversedRepayments: number; reversedPaise: string; daily: { date: string; collectedPaise: string; repayments: number }[] };
  overdue: { loans: number; installments: number; contractualOverduePaise: string; buckets: Record<string, number> };
}

export const ROLE_LABEL: Record<Role, string> = { LOAN_OFFICER: 'Loan officer', MANAGER: 'Manager', AUDITOR: 'Auditor' };
export const can = {
  createBorrower: (r?: Role) => r === 'LOAN_OFFICER' || r === 'MANAGER',
  createLoan: (r?: Role) => r === 'LOAN_OFFICER' || r === 'MANAGER',
  disburse: (r?: Role) => r === 'MANAGER',
  postRepayment: (r?: Role) => r === 'LOAN_OFFICER' || r === 'MANAGER',
  reverse: (r?: Role) => r === 'MANAGER',
  runAccruals: (r?: Role) => r === 'MANAGER',
  viewLedger: (r?: Role) => r === 'MANAGER' || r === 'AUDITOR',
  viewAudit: (r?: Role) => r === 'MANAGER' || r === 'AUDITOR',
};
