#!/usr/bin/env bash
# Runs partner-binding.test.sql against a throwaway Postgres in Docker:
#
#   bash supabase/partner-binding.test.sh
#
# Builds the prod structure baseline plus every migration from 20261007 to 20261110, then the three
# partner_auth_binding files (each twice), so the functions being patched are the real ones.
set -euo pipefail
cd "$(dirname "$0")"

CONTAINER=gg-partner-binding-test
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

$PSQL < baseline/20261008_prod_doctors_sandbox.sql
# The baseline stubs auth.uid()/auth.jwt() but not the users table the new column points at.
$PSQL -c "create table auth.users (id uuid primary key, email text)"
for file in migrations/2026100[7-9]*.sql migrations/202610[1-9]*.sql migrations/2026110*.sql migrations/2026111*.sql; do
  $PSQL < "$file" >/dev/null
done

# md5 of every partner function, to prove a second run changes nothing.
state() {
  $PSQL -tA -c "select md5(string_agg(pg_get_functiondef(p.oid) || p.provolatile::text, '' order by p.oid))
                from pg_proc p where p.pronamespace in ('doctors'::regnamespace, 'sandbox'::regnamespace) and p.prokind = 'f'"
}

SHARED=migrations/20261128015900_partner_auth_binding_shared.sql
$PSQL < "$SHARED"
$PSQL < "$SHARED"
for schema in sandbox doctors; do
  $PSQL < "migrations/20261128020000_partner_auth_binding_$schema.sql" 2>&1 | grep -E 'NOTICE|ERROR' || true
done
before=$(state)
for schema in sandbox doctors; do
  $PSQL < "migrations/20261128020000_partner_auth_binding_$schema.sql" 2>&1 | grep -E 'NOTICE|ERROR' || true
done
$PSQL < "$SHARED"
if [[ "$before" == "$(state)" ]]; then echo "PASS | second run changes nothing"; else echo "FAIL | second run changed a function"; fi

$PSQL < partner-binding.test.sql 2>&1 | grep -E 'PASS|FAIL|ERROR'
