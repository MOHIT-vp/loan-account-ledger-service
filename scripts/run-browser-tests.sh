#!/usr/bin/env bash
# Browser workflow tests: fresh isolated test database -> built API + built console -> Playwright (local Chrome).
# Nothing existing is dropped; the database is a new loan_ledger_test_<timestamp>.
set -euo pipefail
cd "$(dirname "$0")/.."
API_PORT=${API_PORT:-3110}
WEB_PORT=${WEB_PORT:-3310}
set -a; . ./.env.test; set +a
URL=$(npx ts-node -e "require('./scripts/prepare-db').prepareDatabase('.env.test', true).then((u: string)=>process.stdout.write(u))")
echo "browser tests: database $(echo "$URL" | sed -E 's#.*/([^/?]+).*#\1#')"
npm run build >/dev/null
( cd frontend && npm run build >/dev/null && cp -R .next/static .next/standalone/.next/static && { [ ! -d public ] || cp -R public .next/standalone/public; } )
mkdir -p tmp
DATABASE_URL="$URL" PORT=$API_PORT ACCRUAL_CRON_ENABLED=false node dist/src/main.js > tmp/browser-api.log 2>&1 &
API_PID=$!
API_BASE_URL="http://127.0.0.1:$API_PORT" PORT=$WEB_PORT HOSTNAME=127.0.0.1 node frontend/.next/standalone/server.js > tmp/browser-web.log 2>&1 &
WEB_PID=$!
cleanup() { kill $API_PID $WEB_PID 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$API_PORT/api/v1/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$WEB_PORT/login" >/dev/null 2>&1 && break
  sleep 1
done
cd frontend
CONSOLE_URL="http://127.0.0.1:$WEB_PORT" npx playwright test "$@"
