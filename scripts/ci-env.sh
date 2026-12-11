#!/usr/bin/env bash
# Writes .env, .env.test and .env.replay for a CI run with freshly generated secrets.
# For CI only: the database is a disposable service container reachable on localhost.
set -euo pipefail
cd "$(dirname "$0")/.."
rand() { openssl rand -hex "$1"; }
JWT=$(rand 32); OFF=$(rand 12); MGR=$(rand 12); AUD=$(rand 12)
PG=${PGPASSWORD:?PGPASSWORD must be set to the CI database password}
write() { # file port database
  cat > "$1" <<EOT
NODE_ENV=development
PORT=$2
DATABASE_URL="postgresql://loan_ledger:${PG}@localhost:5432/$3?schema=public&connection_limit=20"
JWT_SECRET=$JWT
JWT_EXPIRES_IN_SECONDS=3600
ACCRUAL_CRON_ENABLED=false
ACCRUAL_TIMEZONE=Asia/Kolkata
SEED_LOAN_OFFICER_PASSWORD=$OFF
SEED_MANAGER_PASSWORD=$MGR
SEED_AUDITOR_PASSWORD=$AUD
EOT
}
write .env 3100 loan_ledger_dev
write .env.test 3199 loan_ledger_test
write .env.replay 3101 loan_ledger_replay
# the dev database for the Newman run: create, migrate and seed it
PGPASSWORD="$PG" psql -h localhost -U loan_ledger -d loan_ledger -c "CREATE DATABASE loan_ledger_dev" >/dev/null 2>&1 || true
echo "wrote .env, .env.test, .env.replay (secrets generated for this run)"
