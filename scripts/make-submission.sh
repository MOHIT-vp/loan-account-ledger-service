#!/usr/bin/env bash
# Builds a clean submission ZIP next to the project folder.
# Excludes dependencies, build output, test artefacts, temp files, real env files, local database data and
# tool-generated files. Refuses to build if the secret scan finds a secret value in the files.
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/scan-secrets.sh
NAME=loan-account-ledger-service
OUT="$(cd .. && pwd)/${NAME}-submission.zip"
rm -f "$OUT"
cd ..
zip -rq "$OUT" "$NAME" \
  -x "$NAME/node_modules/*" "$NAME/dist/*" "$NAME/tmp/*" "$NAME/coverage/*" "$NAME/submission/*" \
     "$NAME/reports/coverage/*" "$NAME/reports/coverage-frontend/*" \
     "$NAME/frontend/node_modules/*" "$NAME/frontend/.next/*" "$NAME/frontend/out/*" \
     "$NAME/frontend/test-results/*" "$NAME/frontend/playwright-report/*" "$NAME/frontend/next-env.d.ts" \
     "$NAME/frontend/AGENTS.md" "$NAME/frontend/.env" "$NAME/frontend/.env.local" "$NAME/frontend/*.tsbuildinfo" \
     "$NAME/.env" "$NAME/.env.test" "$NAME/.env.replay" "$NAME/.git/*" "$NAME/*.zip" "$NAME/**/.DS_Store" "$NAME/.DS_Store"
echo "created $OUT ($(du -h "$OUT" | cut -f1))"
