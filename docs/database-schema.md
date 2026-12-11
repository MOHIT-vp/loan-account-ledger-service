# Database schema

PostgreSQL 17, managed by Prisma migrations (`prisma/migrations/`):

- `20261211014621_init`: tables, enums, keys and indexes generated from `prisma/schema.prisma`.
- `20261211014622_integrity_constraints`: hand-written SQL for the rules Prisma cannot express (CHECK constraints, triggers, a partial unique index and a GiST exclusion constraint).

## How money is stored

| Concern | Rule |
|---|---|
| Currency | INR only |
| Storage | Every monetary column is `BIGINT` holding **whole paise** (1 INR = 100 paise). No floating-point column ever stores money. |
| Rates | Integer **basis points** (`annual_rate_bps`: 1800 = 18.00 % p.a.) |
| TypeScript | `bigint` end to end. Interest/EMI maths uses `decimal.js` with 40 significant digits. |
| Rounding | **ROUND_HALF_UP** whenever a computed amount is converted to paise. Each schedule line and each accrual period is rounded once. The final instalment absorbs rounding so schedule principal equals the loan principal exactly. |
| JSON | Monetary fields end in `Paise` and are serialised as base-10 integer **strings** (`"amountPaise": "125050"` = INR 1,250.50). Input accepts either a digit string or a safe JSON integer. |

## ER diagram (implemented schema)

```mermaid
erDiagram
  users {
    uuid id PK
    varchar email UK
    varchar password_hash
    UserRole role
    boolean active
  }
  borrowers {
    uuid id PK
    varchar borrower_code UK
    varchar full_name
    varchar phone
    varchar group_name
    uuid created_by
  }
  loan_products {
    uuid id PK
    varchar code UK
    InterestMethod interest_method
    RepaymentFrequency frequency
    int annual_rate_bps
    int min_term
    int max_term
    bigint min_principal_paise
    bigint max_principal_paise
    int overdue_interest_rate_bps
    int penalty_rate_bps
    int grace_days
  }
  loans {
    uuid id PK
    varchar loan_number UK
    uuid borrower_id FK
    uuid product_id FK
    LoanStatus status
    bigint principal_paise
    InterestMethod interest_method
    RepaymentFrequency frequency
    int annual_rate_bps
    int term_count
    int overdue_interest_rate_bps
    int penalty_rate_bps
    int grace_days
    jsonb terms_snapshot
    date disbursement_date
    timestamptz disbursed_at
    timestamptz closed_at
    uuid last_reopen_reversal_id FK
  }
  repayment_reversals {
    uuid id PK
    uuid repayment_id UK
    uuid loan_id FK
    uuid ledger_transaction_id UK
    varchar reason
    boolean reopened_loan
    uuid reversed_by_id FK
    timestamptz reversed_at
    varchar request_id
  }
  schedule_installments {
    uuid id PK
    uuid loan_id FK
    int seq
    date due_date
    bigint opening_balance_paise
    bigint principal_paise
    bigint interest_paise
    bigint total_paise
    bigint closing_balance_paise
  }
  repayments {
    uuid id PK
    uuid loan_id FK
    varchar external_event_id UK
    varchar idempotency_key
    bigint amount_paise
    timestamptz occurred_at
    timestamptz received_at
    date value_date
    boolean out_of_order
    char request_fingerprint
    uuid ledger_transaction_id FK
    uuid posted_by
  }
  repayment_allocations {
    uuid id PK
    uuid repayment_id FK
    uuid installment_id FK
    AllocationComponent component
    bigint amount_paise
  }
  repayment_events {
    bigint id PK
    varchar external_event_id
    varchar idempotency_key
    uuid loan_id
    DeliveryOutcome outcome
    boolean out_of_order
    uuid repayment_id
    int http_status
    varchar error_code
  }
  idempotency_records {
    varchar scope PK
    varchar key PK
    char request_fingerprint
    int response_status
    jsonb response_body
    uuid loan_id
  }
  ledger_accounts {
    uuid id PK
    varchar code UK
    AccountType type
    EntryDirection normal_balance
  }
  ledger_transactions {
    uuid id PK
    LedgerTransactionType type
    uuid loan_id FK
    date value_date
    timestamptz posted_at
    uuid reverses_transaction_id UK
    uuid created_by
    varchar request_id
  }
  ledger_entries {
    bigint id PK
    uuid transaction_id FK
    uuid account_id FK
    uuid loan_id FK
    EntryDirection direction
    bigint amount_paise
  }
  accrual_records {
    uuid id PK
    uuid loan_id FK
    uuid installment_id FK
    ChargeType charge_type
    date period_start
    date period_end
    int days
    bigint base_paise
    int rate_bps
    bigint amount_paise
    uuid ledger_transaction_id FK
    uuid accrual_run_id FK
  }
  accrual_runs {
    uuid id PK
    date as_of_date
    varchar trigger
    int loans_scanned
    int records_created
    bigint total_paise
    int error_count
  }
  audit_logs {
    bigint id PK
    uuid actor_id
    varchar actor_role
    varchar action
    varchar entity_type
    varchar entity_id
    jsonb before
    jsonb after
    varchar request_id
    timestamptz created_at
  }

  borrowers ||--o{ loans : "borrows"
  loan_products ||--o{ loans : "terms copied into"
  loans ||--o{ schedule_installments : "has"
  loans ||--o{ repayments : "receives"
  repayments ||--|{ repayment_allocations : "split into"
  schedule_installments ||--o{ repayment_allocations : "paid by"
  loans ||--o{ ledger_transactions : "journals"
  ledger_transactions ||--|{ ledger_entries : "contains (>= 2, balanced)"
  ledger_accounts ||--o{ ledger_entries : "posted to"
  loans ||--o{ ledger_entries : "sub-ledger dimension"
  repayments ||--|| ledger_transactions : "posted as"
  loans ||--o{ accrual_records : "charged"
  schedule_installments ||--o{ accrual_records : "accrues on"
  ledger_transactions ||--o{ accrual_records : "posted as"
  accrual_runs ||--o{ accrual_records : "created"
  repayments ||--o| repayment_reversals : "reversed by"
  ledger_transactions ||--o| repayment_reversals : "reversal journal"
  loans ||--o{ repayment_reversals : "corrections"
  users ||--o{ repayment_reversals : "authorised"
```

`repayment_events`, `idempotency_records` and `audit_logs` intentionally have no foreign keys. They are append-only logs that must also record requests for loans that do not exist, and rejected attempts.

## Tables

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | Staff accounts (bcrypt hashes, role) | unique email |
| `borrowers` | Synthetic borrowers | unique `borrower_code` |
| `loan_products` | Product catalogue (3 synthetic products) | CHECK rates 0..10000 bps, term and principal ranges, grace 0..90 |
| `loans` | Loan contract. Terms are **snapshotted** from the product into columns and `terms_snapshot` | CHECK principal > 0; lifecycle CHECK ties `status` to `disbursed_at`/`disbursement_date`/`closed_at`; trigger `loans_guard` allows only CREATED→ACTIVE→CLOSED, plus CLOSED→ACTIVE only when `last_reopen_reversal_id` changes to a reversal with `reopened_loan = true`; freezes contract terms and forbids DELETE |
| `schedule_installments` | Repayment schedule persisted at disbursement | unique `(loan_id, seq)`; CHECK `total = principal + interest`, `closing = opening − principal`; immutable |
| `repayments` | One row per unique repayment event | unique `external_event_id`; unique `ledger_transaction_id`; CHECK amount > 0; deferred trigger: allocations must sum to amount; immutable |
| `repayment_allocations` | Split of a repayment by instalment and component | unique `(repayment_id, installment_id, component)`; CHECK amount > 0; trigger: instalment must belong to the repayment's loan; immutable |
| `repayment_events` | Log of every delivery (posted / idempotent replay / duplicate event / rejected) | immutable |
| `idempotency_records` | Stored response per Idempotency-Key | PK `(scope, key)` |
| `ledger_accounts` | Chart of accounts | unique code |
| `ledger_transactions` | Journal headers | partial unique index: one `DISBURSEMENT` per loan; unique `reverses_transaction_id`; deferred trigger: a loan `REVERSAL` must exactly mirror a `REPAYMENT` journal that has a repayment row, on the same loan, and a reversal of a reversal is refused; immutable |
| `repayment_reversals` | Manager-authorised reversal of one repayment | unique `repayment_id`; unique `ledger_transaction_id`; CHECK reason ≥ 10 characters after trimming; trigger: loan, repayment and journal must belong together and the journal must reverse the repayment's journal; immutable |
| `ledger_entries` | Debit/credit lines | CHECK amount > 0; **deferred constraint triggers** verify every transaction has ≥ 2 entries and debits = credits at COMMIT; entry `loan_id` must equal its transaction's `loan_id`; immutable |
| `accrual_records` | Interest/penalty accrual periods | unique `(installment_id, charge_type, period_end)`; **GiST exclusion constraint**: no overlapping periods per instalment and charge type; CHECK `days = period_end − period_start + 1`; immutable |
| `accrual_runs` | Job run history | none |
| `audit_logs` | Append-only audit trail | immutable |

"Immutable" means `BEFORE UPDATE OR DELETE` row triggers and a `BEFORE TRUNCATE` statement trigger raise `IMMUTABLE_RECORD`.

## Derived (not stored) balances

- Loan principal, interest receivable and penalty receivable are the sums of `ledger_entries` per `(loan_id, account)`. The `loans` table has no balance column.
- Paid and outstanding amounts per instalment are aggregates of `repayment_allocations` and `accrual_records` (`src/loans/installment-state.ts`), recomputed under the loan row lock.
