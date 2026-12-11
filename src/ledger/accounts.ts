export const ACCOUNTS = {
  CASH: 'CASH_BANK',
  PRINCIPAL_RECEIVABLE: 'LOAN_PRINCIPAL_RECEIVABLE',
  INTEREST_RECEIVABLE: 'INTEREST_RECEIVABLE',
  PENALTY_RECEIVABLE: 'PENALTY_RECEIVABLE',
  INTEREST_INCOME: 'INTEREST_INCOME',
  OVERDUE_INTEREST_INCOME: 'OVERDUE_INTEREST_INCOME',
  PENALTY_INCOME: 'PENALTY_INCOME',
} as const;

export type AccountCode = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

/** Chart of accounts (seeded). normalBalance = side that increases the account. */
export const CHART_OF_ACCOUNTS: { code: AccountCode; name: string; type: 'ASSET' | 'INCOME'; normalBalance: 'DEBIT' | 'CREDIT' }[] = [
  { code: ACCOUNTS.CASH, name: 'Cash / Bank', type: 'ASSET', normalBalance: 'DEBIT' },
  { code: ACCOUNTS.PRINCIPAL_RECEIVABLE, name: 'Loan principal receivable', type: 'ASSET', normalBalance: 'DEBIT' },
  { code: ACCOUNTS.INTEREST_RECEIVABLE, name: 'Interest receivable (contractual + overdue)', type: 'ASSET', normalBalance: 'DEBIT' },
  { code: ACCOUNTS.PENALTY_RECEIVABLE, name: 'Penalty receivable', type: 'ASSET', normalBalance: 'DEBIT' },
  { code: ACCOUNTS.INTEREST_INCOME, name: 'Contractual interest income', type: 'INCOME', normalBalance: 'CREDIT' },
  { code: ACCOUNTS.OVERDUE_INTEREST_INCOME, name: 'Overdue interest income', type: 'INCOME', normalBalance: 'CREDIT' },
  { code: ACCOUNTS.PENALTY_INCOME, name: 'Penalty income', type: 'INCOME', normalBalance: 'CREDIT' },
];
