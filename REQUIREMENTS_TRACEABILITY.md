# Requirements traceability matrix

Every row marked **Met** was verified by an executed command; a row that was not executed says so in its status. Raw output is in `reports/test-results.txt`, `reports/replay-results.json`, `reports/replay-report.md`, `reports/adversarial-replay-results.json` and `reports/postman-run.txt`. The latest end-to-end run is summarised in `FINAL_VERIFICATION_REPORT.md`.

| Req | Requirement (assignment) | Implementation | Verification (executed) | Status |
|---|---|---|---|---|
| 20 | Data model for borrowers, loan products, loans, repayment schedules, ledger entries; state how money is stored and the rounding rule | `prisma/schema.prisma`, `prisma/migrations/*` (16 tables incl. users, repayments, allocations, reversals, idempotency, repayment events, accruals, audit); BIGINT paise, bps rates, ROUND_HALF_UP (`src/finance/decimal.ts`); `docs/database-schema.md` (ER diagram), `docs/accounting-rules.md` | `test/unit/schedule.spec.ts` (rounding, final-instalment adjustment, 300 random loans amortise exactly), `test/unit/money-ledger.spec.ts`; `loans-ledger.e2e` (schedule persisted exactly, product snapshot, CHECK/immutability) | Met |
| 21 | REST API: create borrowers and loans, disburse, view schedule, post repayment; flat-rate and reducing-balance EMI | `src/borrowers`, `src/loans`, `src/repayments`, `src/finance/schedule.ts`; versioned `/api/v1`; Swagger at `/api/docs`; `docs/api-specification.yaml` | Unit: EMI textbook value, flat totals, zero interest, weekly rate; e2e: create/disburse/schedule/repay; Newman run of 62 requests / 99 assertions; OpenAPI generated and validated (28 paths); Playwright lifecycle through the console | Met |
| 22 | Double-entry ledger: every transaction balanced; balances derived from entries | `src/ledger/*`; deferred constraint triggers `ledger_entries_balanced`, `ledger_transactions_balanced`; immutability triggers; reversal; balances from `ledger_entries` (`LedgerService.loanBalances`, `/loans/:id/balance`) | `loans-ledger.e2e`: unbalanced/single-entry/zero journals rejected at COMMIT, UPDATE/DELETE/TRUNCATE rejected, ledger-derived balance equals entries; unit `validateJournal`; replay: 0 unbalanced journals, debits = credits, 200/200 loans reconciled; adversarial replay: 400/400 reconciled with 173 reversals; `reversals.e2e`: mirror journal and database guards | Met |
| 23 | Idempotent repayment posting; retries post once; explain duplicate detection | Idempotency-Key + SHA-256 fingerprint, `idempotency_records` PK, insert-first-in-transaction, unique `external_event_id` (`src/repayments/repayments.service.ts`); explained in `docs/accounting-rules.md` §7 and `docs/write-up.md` | `repayments.e2e`: identical retries (1 posting), 10 concurrent same-key requests (1 posting), same key + different payload = 409, same event + different key = 1 posting, failure injection then safe retry; replay: 500 duplicate deliveries, 0 re-posted; adversarial replay: 720 duplicates (incl. 6-way identical and 4-way same-event bursts) handled exactly as predicted | Met |
| 24 | Concurrent repayments safe; automated parallel-request test | `SELECT ... FOR UPDATE` loan lock before any balance read (`src/common/tx.ts`), READ COMMITTED transactions, retry on deadlock/serialisation, DB constraints as backstop | `concurrency.e2e`: 20 parallel repayments with exact balances, journal and allocation counts; 5 parallel exceeding the outstanding amount (exactly 2 succeed, 3 rejected); parallel across loans. Mutation check (`reports/mutation-check.txt`, re-executed in the final audit): with `FOR UPDATE` removed from `lockLoan` all 3 tests fail, restored all 3 pass; adversarial replay: 135 bursts incl. overpayment races (exactly 2 of 5 post) and reversal races (exactly 1 wins), 0 mismatches | Met |
| 25 | Role-based access (officer, manager, auditor) and audit trail (who, what, when) | Global `AuthGuard` (JWT + DB user re-check + `@Roles`, default deny); permission matrix in README; `audit_logs` (actor id/role, action, entity, before/after, request id, timestamp), written in the same transaction, immutable, secrets redacted | `auth-audit.e2e`: 15 permission cases + auditor repayment denied; audit rows for borrower/loan/disbursement/repayment with correct actor, role, request id; no passwords/hashes/tokens in audit; audit immutable | Met |
| 26 | Scheduled job accruing interest and penalties on overdue instalments; replay 5,000 synthetic events; report ledger balance, duplicates and out-of-order | `src/accruals/*` (`@Cron` 01:00 IST, `POST /accruals/run`, `npm run accrual:run`), catch-up policy, exclusion constraint; `scripts/generate-dataset.ts`; `scripts/replay.ts` | `accruals.e2e`: exact charges, grace, settled instalments not charged, concurrent and repeated runs idempotent, incremental catch-up, concurrent accrual + repayments reconciled, cron registered and runs through yesterday; replay results below | Met |

## Replay summary (from `reports/replay-results.json`)

| Measure | Measured value |
|---|---|
| Deliveries replayed through the API | 5,000 |
| Unique repayments posted | 4,500 |
| Duplicate deliveries handled (not re-posted) | 500 |
| Out-of-order unique events detected and posted | 459 |
| Failed / rejected deliveries | 0 |
| Total debits = total credits | 3,223,242,120 paise each, difference 0 |
| Unbalanced journal transactions | 0 of 8,957 |
| Loans reconciled | 200 of 200 |
| All 15 replay checks | PASS |
| Throughput (8 workers) | 892.7 repayments/s (baseline before the upgrade: 615.5/s; one run each) |

Full detail is in `reports/replay-report.md`. The pre-upgrade baseline is kept in `reports/baseline/`; every count and paise total is identical.

## Adversarial replay summary (from `reports/adversarial-replay-results.json`)

| Measure | Measured value |
|---|---|
| Requests / steps / concurrency bursts | 5,000 / 4,475 / 135 |
| Responses differing from their prediction | 0 |
| Out-of-order flags matching prediction | 284 of 284 |
| Posted / reversed / reopening reversals | 2,954 / 173 / 30 |
| Duplicates handled / rejections logged | 720 / 628 |
| 5xx responses or transport errors | 0 |
| Loans whose payoff and status match the model | 420 of 420 |
| Ledger difference / loans reconciled | 0 / 400 of 400 (also after an accrual run) |
| All 28 checks | PASS |
| Checker self-test | the 3 corrupted predictions, and nothing else, were flagged |

## Additional prompt-level criteria

| Criterion | Where | Status |
|---|---|---|
| Loan lifecycle CREATED → ACTIVE → CLOSED with validated transitions | `src/loans/loan-state.ts`, DB trigger `loans_guard` | Met (tested) |
| Product terms snapshotted at loan creation | `loans.*` snapshot columns + `terms_snapshot`; `loans-ledger.e2e` | Met (tested) |
| Duplicate disbursement prevention | status check under lock + partial unique index | Met (8 concurrent requests, exactly 1 succeeds) |
| Overpayment policy | reject (422 `OVERPAYMENT`), documented | Met (tested) |
| Partial failure rollback | single DB transaction; failure-injection test via DB trigger | Met (tested) |
| Out-of-order rule and posting-date policy | `docs/accounting-rules.md` §6; `repayments.e2e`; replay | Met (tested) |
| Distinguish contractual vs overdue interest | separate charge types and income accounts | Met (tested) |
| Pagination, DTO validation, uniform errors, health check | `src/common/*`, `/api/v1/health` | Met |
| Secrets via environment; safe `.env.example` | `.env.example`; `.env*` git-ignored; secret scan of reports | Met |
| Docker Compose | `Dockerfile`, `frontend/Dockerfile`, `docker-compose.yml` | Met: database, API and console built and started on arm64; health OK; Newman 62 requests / 99 assertions and Playwright 7 passed / 1 skipped against the containers (`reports/test-results.txt`, `reports/postman-run-docker.txt`) |
| Repayment reversal with audit and closed-loan reopening | `src/repayments/reversals.service.ts`, migration `20261211100000_repayment_reversals`; `docs/accounting-rules.md` §8 | Met (`reversals.e2e`, adversarial replay, Playwright) |
| Refused requests audited; login rate limit; request-id sanitising; security headers | `src/auth/*`, `src/common/request-context.ts`, `src/app.setup.ts`; `docs/security-review.md` | Met (`security.e2e`, `auth-audit.e2e`, Postman folder 5) |
| Reporting: portfolio summary, overdue instalments, search | `src/reports/*`, `GET /loans?search=`, `GET /repayments` filters | Met (`reports.e2e`) |
| Operations console | `frontend/` | Met (59 Vitest tests, 7 Playwright workflows, screenshots in `docs/screenshots/`) |
| CI pipeline | `.github/workflows/ci.yml`, `scripts/ci-env.sh` | **Met**: GitHub Actions run 48766449819 (commit `f93d586`) passed all four jobs: backend, console, browser, containers. See FINAL_VERIFICATION_REPORT.md §2 "GitHub Actions" |
