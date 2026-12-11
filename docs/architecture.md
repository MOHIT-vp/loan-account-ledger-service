# Architecture

## Overview

```mermaid
flowchart LR
  subgraph Clients
    BR[Browser]
    PM[Postman / Newman]
    SW[Swagger UI /api/docs]
    RP[scripts/replay.ts<br/>scripts/adversarial-replay.ts]
  end
  subgraph WEB["Operations console (Next.js 16, React 19)"]
    UI[Pages: overview, borrowers, loans,<br/>repayments, overdue, journal,<br/>trial balance, audit trail]
    BFF[Route handlers /api/session, /api/backend/*<br/>httpOnly session cookie, CSRF header +<br/>same-origin check, path allow-list]
  end
  subgraph API["NestJS API (Node.js 24, TypeScript)"]
    MW[Request-context middleware<br/>X-Request-Id, AsyncLocalStorage]
    G[AuthGuard<br/>JWT HS256 + DB user check + @Roles, default deny]
    VP[ValidationPipe<br/>DTOs, whitelist]
    C[Controllers<br/>auth, borrowers, loan-products, loans,<br/>repayments + reversal, ledger, accruals,<br/>reports, audit-logs, health]
    S[Services<br/>LoansService, RepaymentsService,<br/>RepaymentReversalsService, AccrualsService,<br/>LedgerService, ReconciliationService,<br/>ReportsService, AuditService]
    F[Finance engine (pure)<br/>schedule.ts, allocation.ts, charges.ts<br/>decimal.js, bigint paise]
    CR[AccrualScheduler<br/>@nestjs/schedule cron 01:00 IST]
    EF[GlobalExceptionFilter<br/>uniform error envelope]
  end
  subgraph PG["PostgreSQL 17"]
    T[(Tables)]
    TR[[Deferred balance triggers<br/>immutability triggers<br/>loan lifecycle guard]]
    X[[Unique / partial unique /<br/>GiST exclusion constraints]]
  end
  BR -->|pages + same-origin fetch| UI --> BFF
  BFF -->|Bearer JWT added server-side| MW
  PM & SW & RP -->|HTTPS/JSON| MW --> G --> VP --> C --> S
  S --> F
  CR --> S
  S -->|Prisma interactive transactions<br/>READ COMMITTED + SELECT ... FOR UPDATE| T
  T --- TR
  T --- X
  C -.errors.-> EF
```

## Request flow for a repayment

```mermaid
sequenceDiagram
  autonumber
  participant Cl as Client
  participant API as RepaymentsService
  participant DB as PostgreSQL (one transaction)
  Cl->>API: POST /loans/{id}/repayments (Idempotency-Key, eventId, amountPaise, occurredAt)
  API->>DB: BEGIN
  API->>DB: INSERT idempotency_records ... ON CONFLICT DO NOTHING
  Note over DB: a concurrent request with the same key<br/>blocks here until the first commits/rolls back
  alt key already exists
    API->>DB: SELECT stored record
    API-->>Cl: same fingerprint: stored response (Idempotent-Replayed: true)<br/>different fingerprint: 409
  else new key
    API->>DB: SELECT ... FROM loans WHERE id=$1 FOR UPDATE
    API->>DB: eventId already posted? (duplicate under another key)
    API->>DB: read allocations + accruals (derived balances)
    API->>API: allocate (oldest first, penalty, overdue int., interest, principal)
    API->>DB: [recognise contractual interest] journal + accrual_records
    API->>DB: REPAYMENT journal (Dr cash / Cr receivables)
    API->>DB: repayments + repayment_allocations
    API->>DB: close loan if fully settled
    API->>DB: UPDATE idempotency_records SET response
    API->>DB: INSERT repayment_events, audit_logs
    API->>DB: COMMIT (deferred triggers verify balance + allocation sums)
    API-->>Cl: 201 Created
  end
```

## Key design decisions

| Decision | Reason |
|---|---|
| Integer paise (`BIGINT`/`bigint`), Decimal.js for intermediate maths, ROUND_HALF_UP once per line | Exact money arithmetic with a single, documented rounding point |
| Loan balances derived from `ledger_entries`; instalment status derived from allocations + accruals | One source of truth; no mutable balance to drift or lose updates |
| Global chart of accounts with a `loan_id` dimension on every entry (sub-ledger) | Per-loan balances and a global trial balance from the same rows |
| Balance check in the app **and** in deferred PostgreSQL triggers | An application bug cannot commit an unbalanced journal |
| One row lock per loan (`SELECT ... FOR UPDATE`) taken before any balance read, by repayment, disbursement and accrual alike | Serialises all money movements on a loan. Only one loan is locked per transaction, so no deadlocks. Deadlock/serialisation errors are still retried with back-off (`inTransaction`). |
| Idempotency row inserted first in the same transaction as the posting | The DB primary key decides races. Response, ledger and repayment commit or roll back together. |
| `repayments.external_event_id` UNIQUE | The same business event cannot be posted twice, even under different keys |
| Posting-date accounting for delayed events | Deterministic, auditable, and avoids rewriting posted entries. Retroactive recomputation is out of scope (documented). |
| Accrual periods with an exclusion constraint | Restart/rerun/concurrency safety enforced by the database, not by process memory |
| Injectable `ClockService` and `asOfDate` parameter | Deterministic tests and replay |
| Append-only, immutable audit log written in the same transaction | Who/what/when stays consistent with the change it describes |

## Module map

| Path | Responsibility |
|---|---|
| `src/finance/` | Pure functions: schedules (flat, reducing balance), allocation, overdue charges, Decimal helpers |
| `src/ledger/` | Chart of accounts, journal validation, posting, reversal, trial balance, reconciliation |
| `src/loans/` | Loan creation (term snapshot), disbursement, schedule view, ledger-derived balance, lifecycle rules |
| `src/repayments/` | Idempotent, locked repayment posting; history and search; manager-authorised reversal |
| `src/reports/` | Read-only portfolio summary and overdue-instalment report computed from the ledger and allocations |
| `src/accruals/` | Accrual job, cron scheduler, manual trigger endpoint |
| `src/auth/` | Login (bcrypt) with rate limiting, JWT, global guard with role checks; refused requests are audited |
| `src/audit/` | Audit service (transactional) and read API |
| `src/common/` | Money/date utilities, request context, transaction and lock helpers, errors, serialisation |
| `prisma/` | Schema, migrations, seed |
| `scripts/` | Dataset generator, original and adversarial replays, ledger verification, OpenAPI export/validation, Postman runner, DB preparation, browser-test and screenshot runners, secret scan |
| `frontend/` | Operations console: Next.js App Router pages, server-side session and API proxy, Vitest component tests, Playwright browser workflows |
| `test/unit`, `test/e2e` | Jest unit tests; integration/e2e tests over real HTTP and real PostgreSQL |

## Operations console and session handling

The console is a separate Next.js application (`frontend/`). The API stays the source of truth: the console never computes balances, schedules or allocations; it formats what the API returns (money stays a string of paise until it is displayed).

- **Sign-in.** The browser posts e-mail and password to the console's own `/api/session` route, which calls `POST /auth/login` server-side and stores the JWT in an `httpOnly`, `SameSite=Strict` cookie (`Secure` when `SESSION_COOKIE_SECURE=true`). Page scripts never see the token; nothing is kept in `localStorage`.
- **API calls.** The browser calls `/api/backend/<path>`. The route handler allows only plain path segments under `/api/v1` (no traversal, encoded separators or absolute URLs), forwards an allow-list of request headers (`Content-Type`, `Accept`, `Idempotency-Key`, `X-Request-Id`) and of response headers (`Idempotent-Replayed`, `X-Delivery-Outcome`, `Retry-After`, `X-Request-Id`), adds `Authorization: Bearer <token>` from the cookie, and forwards the client IP in `X-Forwarded-For` so the API's login rate limiter sees the real client.
- **CSRF.** Every mutation must carry `x-ledger-csrf: 1` (a custom header that a cross-site form cannot send) and, when the browser sends an `Origin`, it must be the console's own host. This is on top of `SameSite=Strict`.
- **Headers.** The console sends a Content-Security-Policy (`default-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`, `form-action 'self'`; inline scripts are allowed because Next.js bootstraps with them), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and a restrictive `Permissions-Policy`; `X-Powered-By` is off.
- **Roles.** Navigation and actions are hidden for roles that cannot use them, but authorisation is enforced only by the API; the console shows the API's 403 when a page is opened directly.

## Repayment reversal flow

```mermaid
sequenceDiagram
  participant M as Manager (console or API)
  participant API as RepaymentReversalsService
  participant DB as PostgreSQL
  M->>API: POST /repayments/:id/reversal {reason}
  API->>API: reason trimmed, 10-500 chars
  API->>DB: BEGIN; SELECT loan FOR UPDATE
  API->>DB: re-read repayment + allocations + reversal
  alt already reversed
    API-->>M: 409 REPAYMENT_ALREADY_REVERSED
  else
    API->>DB: INSERT REVERSAL journal (mirror of the repayment journal)
    API->>DB: INSERT repayment_reversals (reopened_loan = loan was CLOSED)
    API->>DB: loan CLOSED -> ACTIVE (only via last_reopen_reversal_id), audit rows
    API->>DB: COMMIT (deferred triggers: balanced, exact mirror, reversal row present)
    API-->>M: 201 {reversal journal, balances after, loanReopened}
  end
```

