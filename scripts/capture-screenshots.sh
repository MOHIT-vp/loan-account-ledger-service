#!/usr/bin/env bash
# Captures the README screenshots from an EXISTING populated database. It is read-only apart from one
# deliberately refused overpayment (422), which the service records in its delivery log as REJECTED; no
# money moves and no journal is posted. Use a replay or test database, never one you care about.
#   scripts/capture-screenshots.sh <database name>      e.g. loan_ledger_adversarial_replay_20261211090853
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${1:?usage: capture-screenshots.sh <database name>}
case "$DB" in *replay*|*test*) ;; *) echo "refusing: database name must contain replay or test"; exit 1;; esac
set -a; . ./.env.replay; set +a
URL=$(node -e "const u=new URL(process.argv[1]);u.pathname='/'+process.argv[2];console.log(u.toString())" "$DATABASE_URL" "$DB")
API_PORT=3120; WEB_PORT=3320
mkdir -p tmp docs/screenshots
DATABASE_URL="$URL" PORT=$API_PORT ACCRUAL_CRON_ENABLED=false node dist/src/main.js > tmp/screens-api.log 2>&1 &
API_PID=$!
API_BASE_URL="http://127.0.0.1:$API_PORT" PORT=$WEB_PORT HOSTNAME=127.0.0.1 node frontend/.next/standalone/server.js > tmp/screens-web.log 2>&1 &
WEB_PID=$!
trap 'kill $API_PID $WEB_PID 2>/dev/null || true' EXIT
for i in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$API_PORT/api/v1/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$WEB_PORT/login" >/dev/null 2>&1 && break
  sleep 1
done
cd frontend
SCREENSHOT_DIR="$PWD/../docs/screenshots" CONSOLE_URL="http://127.0.0.1:$WEB_PORT" npx playwright test e2e/screenshots.spec.ts
