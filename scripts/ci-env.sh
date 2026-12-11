#!/usr/bin/env bash
# Writes .env, .env.test and .env.replay for a CI run with freshly generated secrets.
# For CI only: the database is a disposable service container reachable on localhost.
set -euo pipefail
cd "$(dirname "$0")/.."
rand() { openssl rand -hex "$1"; }
JWT=$(rand 32); OFF=$(rand 12); MGR=$(rand 12); AUD=$(rand 12)
PG=${PGPASSWORD:?PGPASSWORD must be set to the CI database password}
HOST=${PGHOST:-localhost}; PORT=${PGPORT:-5432}
write() { # file port database node_env
  cat > "$1" <<EOT
NODE_ENV=${4:-development}
PORT=$2
DATABASE_URL="postgresql://loan_ledger:${PG}@${HOST}:${PORT}/$3?schema=public&connection_limit=20"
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
write .env.test 3199 loan_ledger_test test # as locally; Next.js refuses a production build under NODE_ENV=development
write .env.replay 3101 loan_ledger_replay
# Base databases, as in the README's local setup. loan_ledger_dev serves the Newman run; loan_ledger_test and
# loan_ledger_replay are the connections from which the tests and replays CREATE their fresh per-run databases.
# Existing databases are left alone; any other error fails the job.
for db in loan_ledger_dev loan_ledger_test loan_ledger_replay; do
  exists=$(PGPASSWORD="$PG" psql -h "$HOST" -p "$PORT" -U loan_ledger -d loan_ledger -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")
  if [ "$exists" != 1 ]; then
    PGPASSWORD="$PG" psql -h "$HOST" -p "$PORT" -U loan_ledger -d loan_ledger -v ON_ERROR_STOP=1 -qc "CREATE DATABASE $db"
    echo "created database $db"
  fi
done
echo "wrote .env, .env.test, .env.replay (secrets generated for this run)"
