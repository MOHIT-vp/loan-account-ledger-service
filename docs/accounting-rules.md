# Accounting rules and financial policies

> All product rates, terms, penalty rates, grace periods and policies below are **synthetic
> implementation assumptions** made for this assignment. They are not regulatory requirements and
> not the policy of any real lender.

## 1. Chart of accounts

| Code | Type | Normal side | Meaning |
|---|---|---|---|
| `CASH_BANK` | Asset | Debit | Cash / bank |
| `LOAN_PRINCIPAL_RECEIVABLE` | Asset | Debit | Principal owed by borrowers |
| `INTEREST_RECEIVABLE` | Asset | Debit | Recognised but uncollected interest (contractual + overdue) |
| `PENALTY_RECEIVABLE` | Asset | Debit | Recognised but uncollected penalties |
| `INTEREST_INCOME` | Income | Credit | Contractual (scheduled) interest |
| `OVERDUE_INTEREST_INCOME` | Income | Credit | Additional interest on overdue principal |
| `PENALTY_INCOME` | Income | Credit | Penalty charges |

There is no funding/capital account, so `CASH_BANK` is negative in the replay: that figure is the net cash paid out (disbursed minus collected). This is a deliberate simplification.

## 2. Journal entries

| Event | Debit | Credit | When |
|---|---|---|---|
| Disbursement | `LOAN_PRINCIPAL_RECEIVABLE` principal | `CASH_BANK` principal | `POST /loans/:id/disburse` (once per loan) |
| Contractual interest recognition | `INTEREST_RECEIVABLE` scheduled interest | `INTEREST_INCOME` | At the **earlier of** the instalment due date (accrual job) or the first collection allocated to that instalment's interest (repayment) |
| Overdue interest accrual | `INTEREST_RECEIVABLE` | `OVERDUE_INTEREST_INCOME` | Accrual job |
| Penalty accrual | `PENALTY_RECEIVABLE` | `PENALTY_INCOME` | Accrual job |
| Repayment | `CASH_BANK` amount | `PENALTY_RECEIVABLE` / `INTEREST_RECEIVABLE` / `LOAN_PRINCIPAL_RECEIVABLE` per allocation | `POST /loans/:id/repayments` |
| Repayment reversal | the receivables the repayment credited (same accounts and amounts) | `CASH_BANK` the repayment amount | `POST /repayments/:id/reversal` (MANAGER, reason required) |

**No double recognition.** Income is credited only when interest is *recognised*, never when it is collected. Each instalment gets exactly one `CONTRACTUAL_INTEREST` accrual record, guarded by the unique and exclusion constraints and by an "already recognised?" check under the loan lock. A collection always credits the receivable. So interest that was accrued and later collected reaches income once.

**Balancing is enforced twice:**
1. In the application, `validateJournal` requires at least 2 lines, positive bigint amounts and debits = credits.
2. In the database, deferred constraint triggers re-check every transaction at COMMIT. An unbalanced or entry-less journal can never be committed.

Posted entries cannot be updated, deleted or truncated (triggers).

## 3. Schedules

| Item | Rule |
|---|---|
| Periodic rate | nominal annual rate ÷ periods per year (12 for monthly, 52 for weekly); no compounding conversion |
| Reducing balance | EMI = P·r·(1+r)^n / ((1+r)^n − 1), rounded HALF_UP to paise; EMI = P/n when r = 0. Interest per period = round(opening balance × r); principal = EMI − interest. **The last instalment takes the remaining balance** as principal. |
| Flat | total interest = round(P × annual rate × n / periods per year). Principal and interest are spread evenly (each rounded); the last instalment absorbs both rounding residues. |
| Zero interest | supported for both methods (EMI = P/n, interest 0) |
| Due dates | first instalment one period after the disbursement date; monthly dates clamp to month end (31 Jan → 28/29 Feb) |
| Persistence | the schedule is generated and stored at disbursement; before that, `GET /schedule` returns a projected preview |

## 4. Payment allocation order

Instalments are paid **oldest first** (by due date, then sequence). Within an instalment the order is:
1. penalty
2. overdue interest
3. contractual interest
4. principal

A payment that would leave money unallocated after **every** obligation of the loan is covered (including future instalments' principal and their not-yet-recognised contractual interest) is an **overpayment** and is **rejected** (HTTP 422 `OVERPAYMENT`), with nothing posted. A payment that covers everything exactly closes the loan (`ACTIVE → CLOSED`). There is no prepayment rebate: early settlement pays the remaining scheduled interest.

## 5. Overdue interest and penalties (scheduled job)

| Item | Rule |
|---|---|
| Overdue | an instalment is overdue on date D when `due_date < D` and its scheduled principal + contractual interest is not fully paid |
| Day count | **Actual/365**, simple interest: `round_half_up(base × annual rate × days / 365)` |
| Overdue interest | base = overdue (unpaid) principal of the instalment; rate = loan's `overdue_interest_rate_bps`; accrues from due date + 1, no grace |
| Penalty | base = unpaid principal + unpaid contractual interest; rate = `penalty_rate_bps`; accrues from due date + grace days + 1 |
| Missed periods | catch-up: each run accrues one period per instalment and charge type, from the day after the last accrued period through `asOf`, using the overdue base **at run time**. Days whose charge rounds to 0 paise are not recorded, so they roll into the next period and nothing is lost. |
| Settled instalments | base 0 means no charge |
| Idempotency | unique `(installment, charge, period_end)` + GiST exclusion on overlapping date ranges + computation from the last `period_end` under the loan lock, so re-runs, restarts and concurrent runs never double-charge |
| Schedule | NestJS `@Cron('0 0 1 * * *', Asia/Kolkata)` accrues **through yesterday** (the last completed business day), so a payment made any time on its due date is never charged. Enable with `ACCRUAL_CRON_ENABLED=true`. Manual: `POST /api/v1/accruals/run {asOfDate}` (MANAGER) or `npm run accrual:run -- --as-of YYYY-MM-DD`. |

Synthetic product terms (seeded in `prisma/seed.ts`):

| Code | Method | Frequency | Rate p.a. | Term | Principal (INR) | Overdue int. p.a. | Penalty p.a. | Grace |
|---|---|---|---|---|---|---|---|---|
| `WEEKLY_GROUP` | Reducing balance | Weekly | 26 % | 12–52 weeks | 5,000 – 1,00,000 | 26 % | 36 % | 3 days |
| `MONTHLY_EMI` | Reducing balance | Monthly | 18 % | 6–36 months | 25,000 – 5,00,000 | 18 % | 24 % | 5 days |
| `FLAT_RATE` | Flat | Monthly | 14 % flat | 6–24 months | 20,000 – 3,00,000 | 14 % | 24 % | 5 days |

## 6. Delayed and out-of-order repayment events (posting-date policy)

- Each repayment stores `occurred_at` (when the payment happened at the source), `received_at` (system receipt time) and `value_date` (the calendar date of `occurred_at` in Asia/Kolkata).
- **Out-of-order rule (per loan):** a new event is out of order when its `occurred_at` is earlier than the greatest `occurred_at` of the repayments already posted on that loan. Equal timestamps are not out of order. Duplicates are classified separately and are never counted as out of order.
- **Processing policy:** delayed events are **posted, never discarded**. Allocation uses the loan's state at **posting time** (posting-date accounting). Penalties or overdue interest already accrued before the delayed event arrived are **not** recomputed or reversed. The original event timestamp is kept for audit (`occurred_at`, `value_date`, `out_of_order = true`).
- Retroactive (event-effective-date) recomputation is **not implemented**. See the limitations in the README.

## 7. Idempotency and duplicate detection

- `POST /loans/:id/repayments` requires an `Idempotency-Key` header (8–100 chars).
- The request fingerprint is the SHA-256 of a canonical form of (loanId, amountPaise, eventId, occurredAt as ISO UTC, reference).
- Same key and same fingerprint returns the stored original response with header `Idempotent-Replayed: true`. Same key with a different fingerprint returns **409** `IDEMPOTENCY_KEY_REUSED`.
- The same `eventId` under a **different** key with the same payload returns the original result (`X-Delivery-Outcome: DUPLICATE_EVENT`). With a different payload it returns **409** `EVENT_ID_CONFLICT`. `repayments.external_event_id` is UNIQUE as the database backstop.
- Only successful results are stored. A failed attempt rolls back completely, including its key reservation, so a retry is safe and re-executes.

## 8. Repayment reversal

A repayment that should not have been posted (bounced payment, wrong loan) is corrected by a **manager-authorised reversal**, never by editing or deleting anything.

- **What is posted.** One `REVERSAL` journal that is the exact mirror of the repayment's journal: every line of the original, with debit and credit swapped and the same amount. It links to the original through `reverses_transaction_id`. The original repayment, its allocations and its journal stay exactly as they were.
- **Effect on balances.** The allocations of a reversed repayment no longer count towards instalment state, so the borrower owes again exactly what that repayment had settled, in the same components (penalty, overdue interest, interest, principal). Interest that was recognised when the repayment arrived **stays recognised**: it becomes a receivable again, it is not taken back out of income.
- **Closed loans reopen.** If the reversal makes a `CLOSED` loan owe money again, the loan returns to `ACTIVE` and the reversal row records `reopened_loan = true`. The database allows `CLOSED → ACTIVE` only in that case (`loans.last_reopen_reversal_id` must point at a reopening reversal).
- **Once per repayment.** `repayment_reversals.repayment_id` is unique. Concurrent attempts serialise on the loan lock; exactly one succeeds and the others get **409** `REPAYMENT_ALREADY_REVERSED`. A reversal journal cannot itself be reversed.
- **Reason and audit.** A reason of 10–500 characters (after trimming) is mandatory and stored on the reversal row and in the audit trail (`REPAYMENT_REVERSED`, plus `LOAN_REOPENED` when applicable), with the manager's identity and the request id.
- **Value date.** The reversal journal is dated on the day it is posted (business time zone), not back-dated to the original payment. Charges accrued between the payment and its reversal are not recomputed (same posting-date policy as section 6).
- **Idempotency is unchanged.** Re-sending the original repayment request after a reversal returns the stored original response (`Idempotent-Replayed: true`); it does not post the payment again. A genuinely new payment needs a new event id.
- **Database backstops.** A deferred trigger checks at COMMIT that every loan `REVERSAL` journal is an exact mirror of a `REPAYMENT` journal that has a repayment row, that it belongs to the same loan, and that a reversal row exists. Reversal rows are immutable.
- **Reconciliation.** Loan-level reconciliation excludes reversed repayments from repayments and allocations and adds a check that reversal journals refund exactly the reversed amounts; cash receipts are compared net of reversals.

