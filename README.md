# Loan Account & Ledger Service

A loan servicing system for microfinance-style lending: a REST API with a **double-entry ledger** as the only source of balances, and an **operations console** for loan officers, managers and auditors.

The API handles borrowers, three loan products (flat-rate and reducing-balance EMI, weekly and monthly), disbursement, repayment schedules, **idempotent and concurrency-safe repayments**, **manager-authorised repayment reversal**, scheduled **interest and penalty accrual**, **role-based access**, an **audit trail that also records refused requests**, login rate limiting and reporting endpoints. The console shows the same data the API computes: schedules, balances, T-account journals, the trial balance and reconciliation, overdue instalments and the audit trail.

Stack: Node.js 24, TypeScript 5.9, NestJS 11, PostgreSQL 17, Prisma 6.19, decimal.js, JWT, Next.js 16 + React 19, Tailwind CSS 4, TanStack Query 5, Jest + Supertest, Vitest + Testing Library, Playwright, Postman/Newman, Docker Compose, GitHub Actions.

> This is an assignment project. It makes no claim of production readiness, regulatory compliance or security certification. All products, rates, penalties, people and events are synthetic.

![Overview for a manager: receivables, 30-day collections, days past due, income recognised and ledger health](docs/screenshots/02-overview-manager.png)

---

## 1. Quick start (macOS, Apple Silicon or Intel)

### Option A: Docker Compose (database, API and console)
Requires Docker Desktop. Copy the template and set `POSTGRES_PASSWORD`, `JWT_SECRET` (`openssl rand -hex 32`) and the three `SEED_*_PASSWORD` values:
```bash
cp .env.example .env
```
```bash
docker compose up --build
```
- Console: `http://localhost:3300`
- API: `http://localhost:3200/api/v1`, Swagger UI at `http://localhost:3200/api/docs`
- PostgreSQL: host port 5433

The API container applies migrations (`prisma migrate deploy`, non-destructive), runs the idempotent seed and starts. Sign in as `officer@example.test`, `manager@example.test` or `auditor@example.test` with the passwords from your `.env`.

### Option B: local PostgreSQL and Node.js
Prerequisites: Node.js ≥ 20.11 (developed on v24), PostgreSQL 17 (`brew install postgresql@17 && brew services start postgresql@17`).
```bash
npm ci
```
Create a role and the databases once (choose your own password):
```bash
psql -d postgres -c "CREATE ROLE loan_ledger LOGIN CREATEDB PASSWORD 'choose-a-password';"
```
```bash
psql -d postgres -c "CREATE DATABASE loan_ledger_dev OWNER loan_ledger;" -c "CREATE DATABASE loan_ledger_test OWNER loan_ledger;" -c "CREATE DATABASE loan_ledger_replay OWNER loan_ledger;"
```
Create `.env` from `.env.example` and fill in real values. `.env.test` is the same with database `loan_ledger_test` and `ACCRUAL_CRON_ENABLED=false`; `.env.replay` uses `loan_ledger_replay`, `PORT=3101` and `ACCRUAL_CRON_ENABLED=false`.
```bash
npm run build && npm run db:migrate && npm run db:seed
```
```bash
npm start
```
Then the console, in a second terminal:
```bash
cd frontend && npm ci && npm run dev
```
The console runs on `http://localhost:3300` and reaches the API through its server-side proxy (`API_BASE_URL`, default `http://127.0.0.1:3100`; see `frontend/.env.example`).

---

## 2. The console

| | |
|---|---|
| ![Loan schedule and balance](docs/screenshots/04-loan-schedule.png) | ![Repayments with a reversed one](docs/screenshots/05-loan-repayments-with-reversal.png) |
| Loan page: payoff and its components, contract terms, the persisted schedule with paid bars and charges. | Repayment history with allocation per instalment; a reversed repayment stays visible, struck through. |
| ![Journal as T-accounts](docs/screenshots/06-loan-journal-t-accounts.png) | ![Trial balance and reconciliation](docs/screenshots/08-trial-balance-reconciliation.png) |
| Every journal drawn as a T-account, totals checked on screen. | Trial balance with debit/credit bars and the loan-level reconciliation checks. |
| ![Overdue instalments](docs/screenshots/09-overdue-instalments.png) | ![Audit trail with refused requests](docs/screenshots/12-audit-denied-access.png) |
| Overdue instalments, most days past due first, with the charges on each. | Audit trail, including refused requests (who tried what, and why it was refused). |

More: [sign-in](docs/screenshots/01-sign-in.png), [loans list](docs/screenshots/03-loans.png), [journal explorer](docs/screenshots/07-journal-explorer-reversals.png), [repayments](docs/screenshots/10-repayments.png), [overpayment refused](docs/screenshots/11-overpayment-refused.png), [phone: overview](docs/screenshots/13-mobile-overview.png), [phone: loan](docs/screenshots/14-mobile-loan.png). The screenshots were taken by `scripts/capture-screenshots.sh` from the database of an adversarial replay run (synthetic data).

What each role sees: officers create borrowers and loans and post repayments; managers also disburse and reverse repayments and see the ledger; auditors see everything read-only, including the ledger and the audit trail. The console hides what a role cannot do, but the API enforces it.

The console never computes money. Balances, schedules, allocations and reconciliation come from the API; the browser only formats strings of paise. The session token lives in an `httpOnly`, `SameSite=Strict` cookie and never reaches page scripts (see [docs/architecture.md](docs/architecture.md#operations-console-and-session-handling)).

---

## 3. Commands

| Command | What it does |
|---|---|
| `npm run build` | Prisma client generation + TypeScript build |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| `npm run db:migrate` / `npm run db:seed` | Apply migrations (non-destructive) / seed accounts, products and users (idempotent) |
| `npm run test:unit` / `npm run test:e2e` / `npm test` | Unit tests / integration tests against a **freshly created** database / both |
| `npm run test:cov` | Unit + integration tests with coverage |
| `npm run replay` | Original 5,000-event replay through the REST API (needs `npm run build`) |
| `npm run replay:adversarial` | Adversarial 5,000-request replay with predicted outcomes (needs `npm run build`); `-- --self-test` checks the checker |
| `npm run verify:ledger -- --env .env` | Independent SQL verification of ledger integrity |
| `npm run accrual:run -- --as-of 2026-03-31` | Run the accrual job manually (same code as the cron) |
| `npm run openapi:export` / `npm run openapi:validate` | Generate / validate `docs/api-specification.yaml` |
| `npm run postman:run` | Run the Postman collection with Newman against a running API |
| `cd frontend && npm test` | Console component and unit tests (Vitest) |
| `scripts/run-browser-tests.sh` | Playwright browser workflows against a fresh database, the built API and the built console |
| `scripts/final-verification.sh` | Everything above, end to end, written to `reports/test-results.txt` |
| `scripts/make-submission.sh` | Clean ZIP (runs the secret scan first) |

---

## 4. Architecture

```mermaid
flowchart LR
  B[Browser] --> C["Console (Next.js)<br/>pages + server-side proxy<br/>httpOnly session cookie"]
  C -->|Bearer JWT added on the server| A
  N[Postman / replays / Swagger] --> A
  A["NestJS API<br/>request id → JWT + role guard → validation → controllers → services"]
  A --> F["Finance engine (pure)<br/>schedules, allocation, charges<br/>decimal.js + bigint paise"]
  A -->|"transactions: SELECT … FOR UPDATE on the loan"| D[("PostgreSQL 17<br/>deferred balance triggers<br/>immutability + lifecycle triggers<br/>unique / exclusion constraints")]
  S["Accrual cron 01:00 IST"] --> A
```

Details: [docs/architecture.md](docs/architecture.md) (request flows, reversal sequence, console security). Schema and full ER diagram: [docs/database-schema.md](docs/database-schema.md). Accounting treatment and policies: [docs/accounting-rules.md](docs/accounting-rules.md). Security controls and dependency review: [docs/security-review.md](docs/security-review.md). One-page write-up: [docs/write-up.md](docs/write-up.md) ([PDF](docs/write-up.pdf)).

### Data model (core)

```mermaid
erDiagram
  borrowers ||--o{ loans : has
  loan_products ||--o{ loans : "terms copied into"
  loans ||--o{ schedule_installments : "schedule"
  loans ||--o{ repayments : receives
  repayments ||--o{ repayment_allocations : "split into"
  schedule_installments ||--o{ repayment_allocations : settles
  repayments ||--o| repayment_reversals : "reversed by"
  loans ||--o{ ledger_transactions : journals
  ledger_transactions ||--o{ ledger_entries : "debit / credit lines"
  ledger_accounts ||--o{ ledger_entries : posts
  ledger_transactions ||--o| repayment_reversals : "mirror journal"
  schedule_installments ||--o{ accrual_records : charges
```

### Money
Integer **paise** in `BIGINT` / `bigint`. Rates in basis points. decimal.js for EMI and interest maths, **ROUND_HALF_UP** when converting to paise, final instalment absorbs rounding. JSON money fields are strings named `…Paise`. The console parses user input into paise with string arithmetic (no floating point) and formats with Indian digit grouping.

---

## 5. API overview (all under `/api/v1`, Bearer JWT except login and health)

| Method & path | Roles |
|---|---|
| `POST /auth/login` (rate limited), `GET /health` | public |
| `GET /auth/me` | all |
| `POST /borrowers` | LOAN_OFFICER, MANAGER |
| `GET /borrowers`, `GET /borrowers/:id` | all |
| `GET /loan-products`, `GET /loan-products/:idOrCode` | all |
| `POST /loans` | LOAN_OFFICER, MANAGER |
| `GET /loans` (search by number or borrower, status filter), `GET /loans/:id`, `/schedule`, `/balance` | all |
| `POST /loans/:id/disburse` | MANAGER |
| `POST /loans/:loanId/repayments` (header `Idempotency-Key`) | LOAN_OFFICER, MANAGER |
| `GET /loans/:loanId/repayments`, `GET /repayments` (filters: loan, reversed, out of order, event id), `GET /repayments/:id`, `GET /loans/:loanId/accruals` | all |
| `POST /repayments/:id/reversal` (body `{reason}`) | MANAGER |
| `GET /reports/portfolio-summary`, `GET /reports/overdue-installments` | all |
| `GET /ledger/accounts`, `/ledger/transactions`, `/ledger/transactions/:id`, `/ledger/entries`, `/ledger/trial-balance`, `/ledger/reconciliation` | MANAGER, AUDITOR |
| `GET /audit-logs` (filters: action, actor role, entity) | MANAGER, AUDITOR |
| `POST /accruals/run`, `GET /accruals/runs` | MANAGER (run); MANAGER, AUDITOR (list) |

### Permission matrix

| Capability | LOAN_OFFICER | MANAGER | AUDITOR |
|---|:-:|:-:|:-:|
| Create borrowers / loans | ✓ | ✓ | ✗ |
| Disburse loans | ✗ | ✓ | ✗ |
| Post repayments | ✓ | ✓ | ✗ |
| Reverse a repayment | ✗ | ✓ | ✗ |
| View borrowers, loans, schedules, balances, repayments, accruals, reports | ✓ | ✓ | ✓ (read-only) |
| View ledger, trial balance, reconciliation | ✗ | ✓ | ✓ |
| View audit logs | ✗ | ✓ | ✓ |
| Run accrual job manually | ✗ | ✓ | ✗ |

Routes without an explicit role list are denied by default. On every request the guard re-checks in the database that the user is active and still has the role in the token. Every 401 and 403 is written to the audit trail (route, reason, IP, user if known; never the token).

### Example: post a repayment, then reverse it
```bash
curl -X POST http://localhost:3100/api/v1/loans/$LOAN_ID/repayments -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: pay-2026-000123" -H "Content-Type: application/json" -d '{"amountPaise":"916800","eventId":"evt-2026-000123","occurredAt":"2026-07-01T05:00:00Z"}'
```
```bash
curl -X POST http://localhost:3100/api/v1/repayments/$REPAYMENT_ID/reversal -H "Authorization: Bearer $MANAGER_TOKEN" -H "Content-Type: application/json" -d '{"reason":"Payment returned by the bank"}'
```
- `201` = posted. Repeating the call returns `201` with the same body and `Idempotent-Replayed: true`. The same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.
- The reversal posts a mirror journal, restores what the borrower owes and reopens a closed loan; a second reversal returns `409 REPAYMENT_ALREADY_REVERSED`. Rules: [docs/accounting-rules.md §8](docs/accounting-rules.md#8-repayment-reversal).
- Errors use one envelope: `{statusCode, code, message, details?, requestId, path, timestamp}`.

### Postman
Import `postman/Loan-Ledger-Service.postman_collection.json` and `postman/Local.postman_environment.json`, put your seed passwords into the three `*Password` variables and run the collection in order: log in all roles → borrower → loan → disbursement → idempotent repayment → ledger and reconciliation → accrual → audit → reversal, reports, refused-request audit, correlation id and security headers, login rate limit. `npm run postman:run` does the same headlessly and injects the passwords from `.env`.

---

## 6. Testing

Measured in the final verification run (11 Dec 2026, macOS 26.6.2 on Apple Silicon, development revision `f41576d` (see [FINAL_VERIFICATION_REPORT.md](FINAL_VERIFICATION_REPORT.md)), [reports/test-results.txt](reports/test-results.txt)):

| Suite | Result |
|---|---|
| Backend unit tests (Jest) | 42 passed (3 suites) |
| Backend integration tests: real HTTP, fresh PostgreSQL database per run | 56 passed (9 suites) |
| Backend coverage of `src/` (unit + integration) | statements 90.73%, branches 72.25%, functions 88.57%, lines 92.93% (98 tests) |
| Console component and unit tests (Vitest) | 59 passed (4 files) |
| Console coverage of shared code (pages are covered by Playwright instead) | statements 64.88%, branches 56.59%, functions 63.15%, lines 64.45% |
| Browser workflows (Playwright, local Chrome; desktop and phone viewports) | 7 passed, 1 skipped (the screenshot capture, which runs only with `SCREENSHOT_DIR`); same result against the Docker Compose console |
| Postman collection via Newman, local API and Docker API | 62 requests, 99 assertions, 0 failed (both) |
| OpenAPI specification | generated from the implementation (28 paths) and validated |
| GitHub Actions (Ubuntu, Node 24, PostgreSQL 17 service): backend, console, browser and container-build jobs | all four passed: [run 48766449819](https://github.com/MOHIT-vp/loan-account-ledger-service/actions/runs/48766449819), commit `f93d586` |

What the backend tests cover:
- **Money and schedules:** EMI textbook value, flat totals, zero-interest loans, ROUND_HALF_UP, final-instalment adjustment, a 300-loan randomised amortisation property, month-end and leap-year due dates, IST date boundaries, Actual/365 charges, ₹0.01 and 10^15-paise extremes.
- **Ledger:** unbalanced, single-entry and zero journals rejected by the database at COMMIT; UPDATE, DELETE and TRUNCATE rejected; balances equal entries.
- **Repayments:** identical retries, concurrent same-key requests, same key with a different payload, same event under different keys (sequential and parallel), invalid amounts, overpayment by one paisa, out-of-order events, rollback on an injected failure followed by a safe retry.
- **Reversal:** exact mirror journal, reopening a closed loan, duplicate and 10 concurrent reversals (exactly one wins), reversal racing new repayments, reversing an earlier repayment, RBAC and reason rules, replay of the original request after reversal, database guards, immutability.
- **Concurrency and accrual:** parallel repayments with exact balances; parallel repayments exceeding the outstanding amount; accrual catch-up, repeated and concurrent runs, accrual racing repayments.
- **Security and audit:** permission matrix, audited 401/403, login rate limit with `Retry-After`, request-id propagation and sanitising, security headers, no secrets in responses or audit rows.

The console's Vitest suite covers money parsing and formatting, the proxy's path and CSRF rules, the T-account, schedule and balance components, the repayment form (local validation, paise conversion, idempotency key reused on retry), the reversal form, role helpers and the error and pagination states. Playwright drives the full lifecycle in a real browser against a real API and database: officer creates a borrower and a loan, manager disburses, officer is refused an overpayment then posts a repayment, manager reverses it, auditor finds the reversal in the audit trail and a reconciled trial balance. It also checks role-based navigation, a refused page, filters, a wrong password, that the session cookie is `httpOnly` and unreadable from page scripts, that a cross-site style POST is refused, and that phone-sized pages do not overflow.

---

## 7. Replays

Both replays create a fresh database, start the built API with the cron disabled and drive it over HTTP.

**Original 5,000-event replay** (`npm run replay`, [report](reports/replay-report.md)): 200 borrowers, 200 loans, 4,500 unique repayment events, 500 duplicate deliveries, about 500 deliberately delayed, weekly accrual. Latest run: 4,500 posted, 500 duplicates handled, 459/459 delayed events flagged, 0 failed deliveries; debits = credits = 3,223,242,120 paise; 8,957 journals, 27,463 entries; 200/200 loans reconciled; 892.7 repayments/s on this machine (8 workers). The baseline run before this upgrade is kept in [reports/baseline/](reports/baseline/) for comparison; the financial results are identical.

**Adversarial 5,000-request replay** (`npm run replay:adversarial`, [report](reports/adversarial-replay-report.md)): 420 loans (20 never disbursed), exactly 5,000 requests in 4,475 steps, including 135 concurrency bursts (same request ×6, same event under new keys ×4, different events ×8, overpayment races ×5, reversal races ×4, reversal against a new repayment ×2), 30 loans paid off exactly, refused, reopened by a reversal and paid again, late arrivals, replays after reversal, cross-loan key and event reuse, tampered and missing tokens, wrong roles and malformed input. Every request's outcome is predicted in advance by an independent model while the scenario is generated; concurrency bursts are checked as a group. The end state is then checked against the model loan by loan (payoff, status), in the database (repayments, reversals, delivery log, audit rows) and by the reconciliation endpoint and independent SQL. Latest run: 0 of 5,000 responses differed from their prediction; 284/284 predicted out-of-order flags matched; 0 transport errors or 5xx; 2,954 posted, 173 reversed, 30 reopened, 720 duplicates handled, 628 rejections logged; payoff and status matched the model for every loan; debits = credits; 400/400 loans reconciled; 28/28 checks passed, again after an accrual run. `--self-test` corrupts three predictions on purpose and confirms the checker reports exactly those three.

---

## 8. Design decisions (short)

- **Ledger as the only balance source.** Loans have no balance column. Instalment status is derived from immutable allocations and accrual records.
- **Defence in depth.** Application validation plus database guarantees: deferred balance triggers, immutability triggers, the lifecycle guard, unique, partial-unique and exclusion constraints, and a deferred trigger that only accepts reversal journals that exactly mirror a repayment.
- **Corrections append, never edit.** A reversal is a new journal and a new row; the original repayment, allocations and journal are untouched and stay visible.
- **One lock protocol.** Disbursement, repayment, reversal and accrual all `SELECT … FOR UPDATE` the loan before reading balances, one loan per transaction, so they cannot deadlock. Retryable errors are retried.
- **Idempotency in the same transaction as the money movement.** Key reservation, ledger entries, repayment and stored response commit or roll back together.
- **Posting-date accounting** for delayed events and reversals; original timestamps are kept.
- **The browser never holds a token.** The console is a thin server-side proxy with a cookie session, a path allow-list and a CSRF header.

## 9. Known limitations

- Delayed events and reversals use **posting-date** accounting: penalties and overdue interest accrued before a delayed payment arrived, or between a payment and its reversal, are not recomputed.
- Catch-up accrual uses the overdue base at run time for all missed days (at most one day with the daily cron; weekly in the original replay).
- No prepayment rebate, write-off, restructuring or refund flow. Overpayments are rejected rather than parked in a suspense account. Only repayments can be reversed (not disbursements or accruals), and a reversal needs one manager, not two (no maker-checker).
- No funding/capital account, so `CASH_BANK` shows net cash outflow (negative); the console says so under the trial balance.
- Idempotency keys are global per scope (not per client) and never expire.
- The login rate limiter is in memory: limits reset on restart and are per API instance. No refresh tokens, password reset or user management API; users are seeded.
- The console's Content-Security-Policy allows inline scripts (Next.js bootstrap). Console coverage is measured for shared code only; pages are exercised by Playwright, which does not measure coverage.
- `npm audit --omit=dev` (what the API ships) reports 0 vulnerabilities. The full backend audit still lists 28 findings (5 high, 23 moderate) in development tools only: Newman and its Postman libraries, Jest, and faker. Their fixes need major-version changes that would alter the test tooling or the seeded datasets; exposure is assessed in [docs/security-review.md](docs/security-review.md).
- The API Docker image keeps dev dependencies (the Prisma CLI is needed for `migrate deploy` at start-up).

## 10. Cleaning up

Test and replay runs create new databases (`loan_ledger_test_<timestamp>`, `loan_ledger_replay_<timestamp>`, `loan_ledger_adversarial_replay_<timestamp>`) instead of resetting existing ones. List them and drop the ones you no longer need:
```bash
psql -d postgres -c "SELECT datname FROM pg_database WHERE datname ~ '^loan_ledger_(test|replay|adversarial_replay)_[0-9]{14}$';"
```
```bash
psql -d postgres -c 'DROP DATABASE "loan_ledger_test_YYYYMMDDHHMMSS";'
```
Docker Compose projects used by the verification scripts keep their volumes; `docker volume ls` lists them.

## 11. Project layout

```
src/              NestJS API (finance engine, ledger, loans, repayments + reversal, accruals, reports, auth, audit)
prisma/           schema.prisma, migrations/, seed.ts
test/unit         unit tests          test/e2e   integration tests (real PostgreSQL)
frontend/         operations console (Next.js): src/app pages and route handlers, src/components, tests/ (Vitest), e2e/ (Playwright)
scripts/          dataset generator, original and adversarial replays, verify-ledger, OpenAPI, Postman runner, browser tests,
                  screenshots, secret scan, final verification, submission ZIP
data/             synthetic-dataset.json (seed 20261211), adversarial-dataset.json (seed 20261212)
docs/             architecture, database schema + ER, accounting rules, security review, OpenAPI spec, write-up, screenshots
reports/          test-results.txt, replay and adversarial replay reports, Postman runs, baseline/, FINAL_VERIFICATION_REPORT inputs
postman/          collection + Local environment
.github/workflows CI: backend, console, browser workflows, container builds
```
