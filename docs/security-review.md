# Security review

This is a self-review of the controls in this repository and of what they do not cover. It is not a penetration test, an external audit or a certification. Every control listed under "Implemented" is backed by an automated test, a test step or a script; the evidence column says which one.

## Threat model in brief

- **Assets:** loan balances and the ledger (integrity matters more than confidentiality here), borrower personal data (synthetic in this project), staff credentials and sessions, the audit trail.
- **Actors:** staff with one of three roles, an unauthenticated network user, a malicious web page open in the same browser as a signed-in staff member, an integration that retries or reorders repayment events.
- **Out of scope:** host and network hardening, TLS termination (expected at a reverse proxy), secrets management beyond environment variables, denial of service beyond the login limiter.

## Implemented controls

| Area | Control | Evidence |
|---|---|---|
| Authentication | bcrypt password hashes (cost 10); a dummy hash is compared for unknown e-mails so response time does not reveal which accounts exist; one generic error for wrong e-mail and wrong password | `auth-audit.e2e`, browser test "wrong password" |
| Tokens | JWT HS256 only (algorithm pinned on sign and verify), 1-hour expiry by default; the API refuses to start unless `JWT_SECRET` is at least 32 characters; on every request the guard re-reads the user and rejects inactive users or a role that no longer matches the token | `src/auth/auth.module.ts`, `auth-audit.e2e` |
| Authorisation | Global guard, default deny: a route without a role list is refused; role matrix tested case by case | `auth-audit.e2e` (permission matrix), Playwright role navigation |
| Brute force | Login limiter per IP + account (default 10 per 60 s) and per IP (default 50 per 60 s), `429 LOGIN_RATE_LIMITED` with `Retry-After`; success clears the account counter; the attempt is audited | `security.e2e`, Postman rate-limit probe |
| Client IP | `trust proxy` defaults to loopback only, so `X-Forwarded-For` from the internet cannot choose the rate-limit bucket; Docker Compose sets `uniquelocal` because the console reaches the API over the Compose network | `src/app.setup.ts`, `docker-compose.yml` comment |
| Audit | Every state change writes an audit row in the same transaction (actor, role, action, entity, before/after, request id, time). Every 401/403 and every refused login is audited, with the reason and the client IP, never the token. Keys named like password/token/secret/authorization are replaced with `[REDACTED]`; audit rows are immutable | `auth-audit.e2e`, `security.e2e`, Newman secret leak check |
| Input | DTO validation with `whitelist` + `forbidNonWhitelisted`; money only as strings of whole paise between 1 and 10^15; UUID path parameters parsed; `X-Request-Id` accepted only if it matches `[A-Za-z0-9._:-]{1,100}` (otherwise replaced) | `repayments.e2e`, `security.e2e` |
| Errors | Uniform error body without stack traces or SQL; unexpected errors are logged server-side with the request id and returned as `500 INTERNAL_ERROR` | `http-exception.filter.ts`, e2e error-envelope checks |
| Headers (API) | helmet defaults (CSP, `X-Content-Type-Options`, frame denial, no `X-Powered-By`) | `security.e2e`, Postman header test |
| Data integrity | Balanced journals and immutability enforced by PostgreSQL triggers; lifecycle guard; reversal journals must mirror a repayment; unique event ids; idempotency in the same transaction as the money movement | `loans-ledger.e2e`, `reversals.e2e`, both replays |
| Console session | JWT kept server-side in an `httpOnly`, `SameSite=Strict` cookie (`Secure` when configured); never in `localStorage` or page scripts | Playwright: cookie flags and `document.cookie` check |
| Console CSRF | Mutations need `x-ledger-csrf: 1` and, when an `Origin` is present, the console's own host | `tests/proxy.test.ts`, Playwright cross-site POST refused |
| Console proxy | Only plain path segments under `/api/v1` are forwarded (no `..`, encoded slashes, backslashes or absolute URLs); request and response headers are allow-listed; the browser's cookies are never forwarded to the API | `tests/proxy.test.ts` |
| Console headers | CSP `default-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`, `form-action 'self'`; `X-Frame-Options: DENY`; `nosniff`; `Referrer-Policy: same-origin`; `Permissions-Policy` | `frontend/next.config.ts` |
| Secrets in the repository | Only `.env.example` files are committed; `scripts/scan-secrets.sh` checks every committed or generated file for the values of the local passwords, JWT secret and database password, and for JWT-shaped strings; the submission ZIP refuses to build if it finds any | final verification step "Secret scan" |
| CI secrets | CI generates random throwaway secrets per run (`scripts/ci-env.sh`); none are stored in the workflow | `.github/workflows/ci.yml` |

## Known gaps and accepted risks

- **No refresh tokens, revocation list, password reset, MFA or user management API.** A stolen JWT is valid until it expires (default 1 hour) unless the user is deactivated in the database, which the guard checks on every request.
- **Login limiter is in memory and per process.** Limits reset on restart and multiply with the number of replicas. A shared store (PostgreSQL or Redis) would fix this.
- **No maker-checker for reversals.** One manager can reverse a repayment; the reason and identity are audited but not approved by a second person.
- **Console CSP allows inline scripts** because Next.js bootstraps with inline scripts; a nonce-based CSP would remove that.
- **No TLS in the provided setup.** The console's cookie is `Secure` only when `SESSION_COOKIE_SECURE=true`; Docker Compose sets it to `false` so the stack works on `http://localhost`.
- **Personal data** (names, phone numbers, addresses of borrowers) is stored in plain columns, not encrypted at field level. All data in this project is synthetic.
- **Audit logs are protected by triggers, not by a separate store.** A database superuser can still disable triggers.

## Dependency review (`npm audit`)

### What was changed

The vulnerable packages are transitive. `npm audit fix --force` would downgrade Newman to 4.x and move Prisma, Jest and faker to new major versions, so it was not used. Instead, `package.json` `overrides` pin patched releases **within the same major version** of each affected package:

| Package | Was | Now | Pulled in by | Advisory fixed |
|---|---|---|---|---|
| `effect` | 3.21.0 | 3.22.6 | Prisma CLI → `@prisma/config` | ReDoS in `Schema.TemplateLiteral` (high) |
| `deepmerge-ts` | 7.1.5 | 8.0.2 | Prisma CLI → `@prisma/config` | stack exhaustion on recursive objects (high) |
| `handlebars` | 4.7.8 | 4.7.10 | Newman → postman-runtime | template injection, prototype pollution (critical) |
| `lodash` | 4.17.21 | 4.18.1 | Newman | `_.template` code injection, prototype pollution (high) |
| `node-forge` | 1.3.1 | 1.4.4 | Newman → postman-runtime | signature forgery, ASN.1 and TLS issues (high) |
| `underscore` | 1.12.1 | 1.13.8 | Newman → httpntlm | unbounded recursion (high) |
| `flatted` | 3.2.6 | 3.6.1 | Newman → uvm | recursion DoS, prototype pollution (high) |
| `qs` | 6.5.6 / 6.14.4 | 6.17.2 | Newman → postman-request | DoS (moderate) |
| `jose` | 4.14.4 | 4.15.9 | Newman → postman-runtime | JWE resource exhaustion (moderate) |

`deepmerge-ts` is the only major step. `@prisma/config` uses only its `deepmerge` export, and only to merge `prisma.config.*` files (this project has none). It was checked by loading a temporary config file with `prisma validate --config`, and by `prisma generate`, `prisma validate` and `prisma migrate status`. After the overrides, the seeded dataset regenerates byte-for-byte, and the unit, integration, Newman, replay and Docker steps all pass (`reports/test-results.txt`).

### Result

| Package set | Before | After (final verification run) |
|---|---|---|
| Backend, production (`npm audit --omit=dev`) | 4 high | **0** |
| Backend, all dependencies | 42 (1 critical, 16 high, 25 moderate) | 28 (0 critical, 5 high, 23 moderate) |
| Console, all dependencies | 0 | 0 |

### Remaining findings and their exposure

All 28 remaining findings are in development and test tooling. None is installed by `npm ci --omit=dev`, none is loaded by the API process, and none receives input from API clients.

| Finding | Severity | Path | Exposure here | Why it is not fixed |
|---|---|---|---|---|
| `@faker-js/faker` `helpers.fake` code execution | high (counted 5 times: faker 9.9.0, plus faker 5.5.3 through Newman → postman-collection, postman-runtime, postman-sandbox) | dataset generator; Postman's `{{$random…}}` variables | `helpers.fake` executes a template string. Neither the generator (`scripts/generate-dataset.ts`) nor postman-collection calls it; both use fixed faker functions on fixed inputs | the fix is faker 10.x (and Newman's copy cannot be changed without forking Newman); faker 10 would change the seeded datasets that the replay results are compared against |
| `csv-parse` prototype replacement | moderate | Newman (CSV iteration data) | the collection runs without CSV data files | fix is csv-parse 7 (major) inside Newman |
| `uuid` buffer bounds (v3/v5/v6 with a `buf` argument) | moderate | Newman, postman libraries | those call forms are not used by this project | fix is uuid 11 (major) inside Newman |
| `glob` absolute `ignore` bypass, and the Jest packages that depend on it | moderate (most of the 23) | Jest 29, babel-plugin-istanbul | used only to find test files in this repository | fix is a Jest major upgrade |

Re-check at any time with `npm audit --omit=dev` (shipped dependencies) and `npm audit` (everything).
