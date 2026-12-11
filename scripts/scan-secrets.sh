#!/usr/bin/env bash
# Fails if any secret VALUE from the local env files (passwords, JWT secret, database password), or anything
# shaped like a signed JWT, appears in files that would be committed or zipped. Prints only file names.
set -uo pipefail
cd "$(dirname "$0")/.."
values=()
for f in .env .env.test .env.replay; do
  [ -f "$f" ] || continue
  while IFS='=' read -r k v; do
    v="${v%\"}"; v="${v#\"}"
    case "$k" in *PASSWORD*|*SECRET*) [ ${#v} -ge 6 ] && values+=("$v");; esac
    if [ "$k" = DATABASE_URL ]; then p=$(node -e "try{console.log(decodeURIComponent(new URL(process.argv[1]).password))}catch{}" "$v"); [ ${#p} -ge 6 ] && values+=("$p"); fi
  done < <(grep -E '^[A-Z_]+=' "$f")
done
files=$(git ls-files --cached --others --exclude-standard | grep -vE '^\.env(\.test|\.replay)?$' | grep -vE '\.(png|jpg|pdf|zip)$')
hits=0
for v in "${values[@]}"; do
  m=$(printf '%s\n' "$files" | xargs grep -lF -- "$v" 2>/dev/null)
  [ -n "$m" ] && { echo "secret value found in: $m"; hits=1; }
done
m=$(printf '%s\n' "$files" | xargs grep -lE 'eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}' 2>/dev/null)
[ -n "$m" ] && { echo "JWT-shaped token found in: $m"; hits=1; }
echo "scanned $(printf '%s\n' "$files" | wc -l | tr -d ' ') files for ${#values[@]} secret values and JWT-shaped tokens: $([ $hits = 0 ] && echo clean || echo FOUND)"
exit $hits
