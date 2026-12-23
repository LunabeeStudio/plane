#!/usr/bin/env bash
# Run the API test suite in Docker, only when apps/api differs from the base branch.
# Usage: api-tests.sh [--force] [pytest args]
# API_TEST_SHARDS sets how many parallel parts the whole suite is split into (default 3).
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

force=0
if [ "${1:-}" = "--force" ]; then
  force=1
  shift
fi

base="$(git merge-base origin/lunabee HEAD)"
if [ "$force" = 0 ] && git diff --quiet "$base" -- apps/api && [ -z "$(git status --porcelain -- apps/api)" ]; then
  echo "apps/api unchanged since origin/lunabee: API tests skipped"
  exit 0
fi

[ -f apps/api/.env ] || cp apps/api/.env.example apps/api/.env

# One stack per worktree, so parallel runs never share containers.
project="apitests-$(printf '%s' "$root" | cksum | cut -d' ' -f1)"
compose=(docker compose -p "$project" -f docker-compose-test.yml)
trap '"${compose[@]}" down -v --rmi local >/dev/null 2>&1' EXIT

"${compose[@]}" build -q api-tests

# With pytest args: one run. Without: the whole suite, in shards that run side by side.
if [ "$#" -gt 0 ]; then
  "${compose[@]}" run --rm api-tests pytest "$@"
  exit
fi

shards="${API_TEST_SHARDS:-3}"
logs="$(mktemp -d)"
"${compose[@]}" up -d --wait test-db test-redis test-mq test-minio >/dev/null 2>&1

pids=()
for ((n = 0; n < shards; n++)); do
  files=()
  while IFS= read -r file; do files+=("$file"); done < <(
    cd apps/api && find plane/tests -name 'test_*.py' | LC_ALL=C sort | awk -v n="$n" -v s="$shards" 'NR % s == n'
  )
  # Each shard has its own database and Redis index.
  "${compose[@]}" run --rm --no-deps -T \
    -e "POSTGRES_DB=plane_$n" \
    -e "DATABASE_URL=postgresql://plane:plane@test-db:5432/plane_$n" \
    -e "REDIS_URL=redis://test-redis:6379/$n" \
    api-tests pytest -q "${files[@]}" >"$logs/$n.log" 2>&1 </dev/null &
  pids+=($!)
done

status=0
for ((n = 0; n < shards; n++)); do
  if wait "${pids[$n]}"; then
    echo "shard $n: $(tail -n 1 "$logs/$n.log")"
  else
    status=1
    echo "shard $n FAILED ($logs/$n.log)"
    grep -E '^(FAILED|ERROR) ' "$logs/$n.log" || tail -n 30 "$logs/$n.log"
  fi
done
exit "$status"
