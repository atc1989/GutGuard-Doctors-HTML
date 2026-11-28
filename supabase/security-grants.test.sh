#!/usr/bin/env bash
# Runs security-grants.test.sql against a throwaway Postgres in Docker:
#
#   bash supabase/security-grants.test.sh
#
# Builds the prod structure baseline plus every migration up to the security-review ones, then
# applies 20261128000000 (server-only order/register) and 20261128010000 (old codes, grants),
# each twice, and checks who can still do what.
set -euo pipefail
cd "$(dirname "$0")"

CONTAINER=gg-security-grants-test
PSQL="docker exec -i $CONTAINER psql -U postgres -v ON_ERROR_STOP=1 -q"

cleanup() { docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; }
trap cleanup EXIT

cleanup
docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD=x postgres:16 >/dev/null
for _ in $(seq 1 60); do
  docker exec "$CONTAINER" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 2
done
sleep 2

$PSQL < baseline/20261008_prod_doctors_sandbox.sql >/dev/null 2>&1
for file in migrations/*.sql; do
  name=$(basename "$file")
  [[ "$name" < "20261007" || "$name" > "20261128" ]] && continue
  $PSQL < "$file" >/dev/null 2>&1 || { echo "build failed at $name"; exit 1; }
done

sed -n '1,/^-- ─── CHECKS/p' security-grants.test.sql | $PSQL
for schema in sandbox doctors; do
  for file in 20261128000000_server_only_order_and_register 20261128010000_old_order_codes_and_grants; do
    $PSQL < "migrations/${file}_$schema.sql"
    # Twice: each file must be safe to re-run.
    $PSQL < "migrations/${file}_$schema.sql"
  done
done
sed -n '/^-- ─── CHECKS/,$p' security-grants.test.sql | $PSQL 2>&1 | grep -E 'NOTICE|ERROR'
