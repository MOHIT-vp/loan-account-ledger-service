#!/usr/bin/env bash
# End-to-end verification of the whole project. Every step's real output is appended to
# reports/test-results.txt (long outputs keep their last 600 lines; re-run the command for the rest).
# Non-destructive: migrations use `migrate deploy`; tests and replays create NEW databases; Docker uses its
# own NEW compose project per run (loanledger-verify-<timestamp>: fresh images built without cache, fresh database
# volume) and stops it at the end while keeping that volume.
# Needs ports 3100, 3101, 3102, 3110, 3200, 3300, 3310 and 5433 to be free.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=reports/test-results.txt
mkdir -p reports tmp
# Record the source revision BEFORE this script rewrites its own (tracked) output files.
REVISION="$(git rev-parse HEAD 2>/dev/null)"
DIRTY="$(git status --porcelain 2>/dev/null | grep -v '^??' | wc -l | tr -d ' ')"
: > "$OUT"
FAILED=0
# strip ANSI colours and mask credentials embedded in connection URLs
strip() { sed -E -e 's/\x1B\[[0-9;]*[A-Za-z]//g' -e 's#(postgres(ql)?://[^:/@ ]+:)[^@ ]+@#\1****@#g'; }
run() { # kind name cmd...   kind = step (counts towards OVERALL) | info (reported, never fails the run)
  local kind="$1" name="$2"; shift 2
  echo "==> $name" | tee -a "$OUT"
  echo "\$ $*" | strip >> "$OUT"
  local start=$(date +%s)
  "$@" 2>&1 | strip >> "$OUT.tmp"
  local rc=${PIPESTATUS[0]}
  echo >> "$OUT.tmp"
  if [ "$(wc -l < "$OUT.tmp")" -gt 600 ]; then tail -n 600 "$OUT.tmp" >> "$OUT"; else cat "$OUT.tmp" >> "$OUT"; fi
  rm -f "$OUT.tmp"
  local status=PASS
  if [ "$rc" -ne 0 ]; then
    if [ "$kind" = info ]; then status="INFO (exit $rc)"; else status="FAIL (exit $rc)"; FAILED=1; fi
  fi
  echo "<== $name: $status ($(( $(date +%s) - start ))s)" | tee -a "$OUT"
  echo >> "$OUT"
}
step() { run step "$@"; }
info() { run info "$@"; }
wait_for() { for _ in $(seq 1 "${2:-90}"); do curl -sf "$1" > /dev/null && return 0; sleep 2; done; return 1; }

{
  echo "Final verification run: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Host: $(uname -srm) | macOS $(sw_vers -productVersion 2>/dev/null) | node $(node -v) | npm $(npm -v) | $(psql --version 2>/dev/null) | $(docker --version 2>/dev/null)"
  echo "Commit: $REVISION$([ "$DIRTY" = 0 ] && echo ' (clean working tree at start)' || echo " (+ $DIRTY uncommitted tracked changes at start)")"
  echo
} >> "$OUT"

# ---------------- backend
step "Backend: clean install from lockfile" bash -c 'rm -rf node_modules dist && npm ci --no-audit --no-fund'
step "Backend: build" npm run build
step "Backend: type check (incl. tests and scripts)" npm run typecheck
step "Backend: lint" npm run lint
step "Backend: apply migrations to the dev database (non-destructive)" npx prisma migrate deploy
step "Backend: seed reference data (idempotent)" npm run db:seed
step "Backend: unit tests" npm run test:unit -- --verbose
step "Backend: integration / e2e tests (real HTTP + fresh PostgreSQL database)" npm run test:e2e -- --verbose
step "Backend: coverage (unit + e2e, fresh database)" bash -c 'npm run test:cov -- --silent 2>&1 | grep -E "Test Suites:|Tests:|Coverage summary|Statements|Branches|Functions|Lines|===" '
step "Backend: export OpenAPI from the implementation" npm run openapi:export
step "Backend: validate OpenAPI" npm run openapi:validate
info "Backend: npm audit (production dependencies)" npm audit --omit=dev
info "Backend: npm audit (all dependencies)" bash -c 'set -o pipefail; npm audit 2>&1 | tail -n 12'

# ---------------- console
step "Console: clean install from lockfile" bash -c 'cd frontend && rm -rf node_modules .next && npm ci --no-audit --no-fund'
step "Console: lint" bash -c 'cd frontend && npm run lint'
step "Console: type check" bash -c 'cd frontend && npx tsc --noEmit'
step "Console: component and unit tests with coverage" bash -c 'cd frontend && npx vitest run --coverage'
step "Console: production build" bash -c 'cd frontend && npm run build'
info "Console: npm audit (all dependencies)" bash -c 'cd frontend && npm audit'

# ---------------- running system
echo "==> Start the API (dev database) for Postman/Newman" | tee -a "$OUT"
ENV_FILE=.env node dist/src/main.js > tmp/app-verify.log 2>&1 &
APP_PID=$!
wait_for http://localhost:3100/api/v1/health 30
step "API: health" curl -sf http://localhost:3100/api/v1/health
step "API: Postman collection via Newman" npm run postman:run
cp reports/postman-run.txt tmp/postman-local.txt
kill "$APP_PID" 2>/dev/null; wait "$APP_PID" 2>/dev/null

step "Browser workflows: Playwright, console + API + fresh database" scripts/run-browser-tests.sh

step "Original 5,000-event replay through the REST API" npm run replay
db_url() { node -e "
  const fs=require('fs');const l=fs.readFileSync('.env.replay','utf8').split('\n').find(x=>x.startsWith('DATABASE_URL='));
  const u=new URL(l.slice(13).replace(/^\"|\"$/g,''));u.pathname='/'+process.argv[1];console.log(u.toString());" "$1"; }
verify() { # database label
  local url; url=$(db_url "$1")
  npx ts-node --transpile-only scripts/verify-ledger.ts --env .env.replay --url "$url" --out "tmp/verify-$2.json" > /dev/null
  node -e "const r=require('./tmp/verify-$2.json');console.log(JSON.stringify({database:r.database,pass:r.pass,sqlChecks:r.sqlChecks,trialBalance:{totalDebitsPaise:r.trialBalance.totalDebitsPaise,totalCreditsPaise:r.trialBalance.totalCreditsPaise,differencePaise:r.trialBalance.differencePaise,unbalancedTransactionCount:r.trialBalance.unbalancedTransactionCount,journalTransactionCount:r.trialBalance.journalTransactionCount},loans:{checked:r.loans.loansChecked,reconciled:r.loans.loansReconciled,mismatches:r.loans.loansWithMismatches}},null,2));process.exit(r.pass?0:2)"
}
export -f db_url verify
REPLAY_DB=$(node -pe "require('./reports/replay-results.json').database")
step "Independent SQL verification of the replay database ($REPLAY_DB)" bash -c "verify $REPLAY_DB replay"

step "Adversarial 5,000-request replay" npm run replay:adversarial
ADV_DB=$(node -pe "require('./reports/adversarial-replay-results.json').database")
step "Independent SQL verification of the adversarial database ($ADV_DB)" bash -c "verify $ADV_DB adversarial"
step "Adversarial checker self-test (3 corrupted predictions must be detected)" npm run replay:adversarial -- --self-test

# ---------------- containers
if docker info > /dev/null 2>&1; then
  PROJECT="loanledger-verify-$(date +%Y%m%d%H%M%S)"
  step "Docker Compose: project $PROJECT has no existing volume (fresh database)" bash -c "! docker volume inspect ${PROJECT}_pgdata > /dev/null 2>&1 && echo 'no volume named ${PROJECT}_pgdata before start'"
  step "Docker Compose: build images without cache" docker compose -p "$PROJECT" build --no-cache
  step "Docker Compose: start PostgreSQL + API + console on a new volume" docker compose -p "$PROJECT" up -d
  info "Docker Compose: images and volume" bash -c "docker compose -p $PROJECT images; docker volume inspect ${PROJECT}_pgdata --format '{{.Name}} created {{.CreatedAt}}'"
  wait_for http://localhost:3200/api/v1/health 90
  wait_for http://localhost:3300/login 60
  step "Docker Compose: all migrations applied to the empty database" bash -c "L=\$(docker compose -p $PROJECT logs api 2>&1); echo \"\$L\" | grep -E 'migrations found|Applying migration|successfully applied'; echo \"\$L\" | grep -q 'All migrations have been successfully applied'"
  step "Docker Compose: API health" curl -sf http://localhost:3200/api/v1/health
  step "Docker Compose: console serves the sign-in page" bash -c 'curl -sf -o /dev/null -w "%{http_code}\n" http://localhost:3300/login'
  step "Docker Compose: Postman collection via Newman" npx ts-node --transpile-only scripts/run-postman.ts --base-url http://localhost:3200
  cp reports/postman-run.txt reports/postman-run-docker.txt
  step "Docker Compose: browser workflows against the containerised console" bash -c 'set -a; . ./.env; set +a; cd frontend && CONSOLE_URL=http://localhost:3300 npx playwright test'
  step "Docker Compose: stop (volume ${PROJECT}_pgdata kept)" docker compose -p "$PROJECT" down
  cp tmp/postman-local.txt reports/postman-run.txt
else
  echo "==> Docker Compose: SKIPPED (Docker daemon not running) - NOT VERIFIED in this run" | tee -a "$OUT"
fi

step "Secret scan of committed and generated files" scripts/scan-secrets.sh

echo "OVERALL: $([ $FAILED -eq 0 ] && echo PASS || echo FAIL)" | tee -a "$OUT"
exit $FAILED
