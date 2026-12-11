# Loan Account & Ledger Service: write-up

## 1. Data model and money handling

The core tables are `borrowers`, `loan_products`, `loans`, `schedule_installments`, `repayments`, `repayment_allocations`, and a double-entry ledger made of `ledger_accounts`, `ledger_transactions` and `ledger_entries`. They are supported by `accrual_records`, `idempotency_records`, `repayment_events`, `repayment_reversals`, `audit_logs` and `users`. A loan **snapshots** its product's terms when it is created, so later product edits cannot change a contract. A DB trigger freezes those terms and allows only `CREATED → ACTIVE → CLOSED`.

**Money** is integer **paise** in PostgreSQL `BIGINT` and TypeScript `bigint`; it is never a float. Rates are basis points. EMI and interest maths use decimal.js (40 significant digits) and are converted to paise once per line with **ROUND_HALF_UP**. The last instalment absorbs rounding, so scheduled principal always equals the loan principal. This holds for flat, reducing-balance and zero-interest loans, and is tested on 300 random loans. JSON carries money as strings in `…Paise` fields.

**Balances are never stored.** Outstanding principal, interest and penalty are sums of ledger entries per loan. Instalment status is aggregated from immutable allocations and accrual records. Every journal must balance. The application validates this, and **deferred PostgreSQL constraint triggers** re-check debits = credits (with at least 2 entries) at COMMIT. Posted rows cannot be updated or deleted. A wrong repayment is corrected by a manager-authorised **reversal**: a new journal that exactly mirrors the original (checked by a deferred trigger), a reversal row with the reason, and, if the loan had closed, a guarded `CLOSED → ACTIVE` reopening. Contractual interest is recognised once, at the earlier of the due date or the first collection. Collections credit the receivable, never income, so interest cannot be recognised twice.

## 2. Idempotency and concurrency

A repayment requires an `Idempotency-Key`. Inside **one transaction** the service:
1. `INSERT`s the key with a SHA-256 fingerprint of the payload (`ON CONFLICT DO NOTHING`). A concurrent request with the same key blocks on the primary-key index until the first one commits.
2. If the key exists with the same fingerprint, returns the **stored response** (`Idempotent-Replayed: true`). A different fingerprint returns **409**.
3. Takes `SELECT … FOR UPDATE` on the loan row. Disbursement and the accrual job use the same lock, always before reading any balance and only one loan per transaction, so lost updates and deadlocks are impossible.
4. Checks `eventId`, which is UNIQUE in `repayments`. A repeat under another key returns the original result.
5. Allocates the payment: oldest instalment first; penalty → overdue interest → interest → principal. Overpayments are rejected.
6. Posts the journal(s), allocations and stored response, plus an audit row, then COMMITs.

Any failure rolls back everything, including the key, so retries after timeouts are safe. Tests verify this with real parallel HTTP requests against PostgreSQL:
- 20 simultaneous payments give exact balances and counts.
- Parallel payments exceeding the outstanding amount: exactly 2 of 5 succeed.
- 10 identical concurrent requests post once.
- A DB-trigger-injected failure leaves no trace.

Removing `FOR UPDATE` makes the concurrency tests fail.

## 3. Results of the 5,000-event replay (measured; `reports/replay-results.json`)

The replay drove all 5,000 deliveries through the REST API:
- 200 synthetic borrowers and 3 products.
- 200 loans disbursed back-dated to Jan–Feb 2026.
- Accrual job run on each simulated Sunday (31 runs).

| Result | Value |
|---|---|
| Unique repayments posted | **4,500** (= unique events in the dataset) |
| Duplicate deliveries handled, none re-posted | **500** |
| Out-of-order unique events detected and posted | **459** (generator's arrival simulation also predicts 459; 500 events were deliberately delayed) |
| Failed / rejected deliveries | **0** |
| Total debits / credits | **3,223,242,120 / 3,223,242,120 paise** (INR 3,22,32,421.20 each) |
| Difference / unbalanced journals | **0 / 0** of 8,957 journals (27,463 entries) |
| Loan-level reconciliation | **200 / 200** loans reconciled; independent SQL checks all pass |
| Loans closed | 26 (174 still active) |
| Time | 13.2 s total, 892.7 repayment requests/s (8 workers) in the final verification run; the pre-upgrade baseline run measured 615/s on the same machine (one run each, so treat the difference as indicative) |

Loan-level reconciliation covers 11 checks per loan; for example, ledger principal = principal − principal allocations, and each receivable and income account matches its accrual and allocation records.

So the ledger **balances** globally and per journal. Every duplicate was detected, and delayed events were posted with their original timestamps kept.

An **adversarial replay** then sends exactly 5,000 more hostile requests (concurrency bursts, overpayment and reversal races, payoff → refusal → reopening → new payment, cross-loan key reuse, bad tokens and roles, malformed input). Each response is predicted beforehand by an independent model: **0 of 5,000** differed, 284/284 delayed events were flagged as predicted, the payoff and status of all 420 loans matched the model, and the ledger balanced and reconciled for all 400 disbursed loans, before and after an accrual run. A self-test corrupts three predictions to prove the checker catches them.

## 4. One improvement with more time

I would implement **event-effective-date (value-date) accounting** for delayed repayments. Today a late-arriving payment is allocated using the loan's state at posting time, so penalties accrued before it arrived stay in place. With more time, a delayed event would trigger a deterministic replay of that loan's allocations and accruals from the event's value date. The differences would be posted as reversal/adjustment journals, keeping the ledger append-only. Borrowers would then never be charged for the system's delay.
