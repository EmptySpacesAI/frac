#!/usr/bin/env bash
# The database-backed checks, for CI (S75): a throwaway Postgres in Docker,
# every migration applied from empty, the result diffed against schema.prisma,
# then every suite with a database half (the SUITES list below is the one place
# they are named), and last verify:auth, which runs `next dev` against a
# database of its own beside this one. Runs on a laptop too:
# `bash scripts/ciDbCheck.sh`, with Docker up and verify:auth's tools on the
# host (docs/development.md → "Local dev").
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="books-ci-${GITHUB_RUN_ID:-local}-$$"
# A run that was cancelled or timed out is killed before its EXIT trap runs,
# leaving its Postgres up on a shared runner: clear any older than an hour.
# The label carries the start time, so no date parsing is needed.
NOW=$(date +%s)
docker ps --filter label=books-ci-db --format '{{.ID}} {{.Label "books-ci-db"}}' | while read -r id started; do
  if [ $((NOW - ${started:-$NOW})) -gt 3600 ]; then docker rm -f "$id" >/dev/null 2>&1 || true; fi
done || true
# Amplify runs Postgres 17, the code's layer alone and node-postgres
# (docs/amplify.md); CODE_LAYER_ONLY=1 below is all three.
PG=16
[ "${CODE_LAYER_ONLY:-}" = 1 ] && PG=17
# A random loopback port: the runner is shared, and 5432 may be taken.
docker run -d --rm --label "books-ci-db=$NOW" --name "$NAME" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=books -e POSTGRES_PASSWORD=books -e POSTGRES_DB=rebase_books \
  "postgres:$PG-alpine" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
PORT=$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')

# Over TCP inside the container: the image's first-boot server listens on the
# socket only, so this passes once the real server is up.
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U books -d rebase_books && break
  sleep 1
done
docker exec "$NAME" psql -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U books -d rebase_books \
  -c "CREATE ROLE books_app LOGIN PASSWORD 'books_app'" \
  -c "GRANT USAGE ON SCHEMA public TO books_app" \
  -c "ALTER DEFAULT PRIVILEGES FOR ROLE books IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO books_app" \
  -c "ALTER DATABASE rebase_books SET frac.disposable = 'on'" \
  -c "CREATE DATABASE books_shadow"

export DATABASE_URL="postgresql://books:books@127.0.0.1:$PORT/rebase_books"
export APP_DATABASE_URL="postgresql://books_app:books_app@127.0.0.1:$PORT/rebase_books"
# CODE_LAYER_ONLY=1: the same suites with the database's policies out of the
# way — the app connected as the tables' owner, whom they don't bind — so
# companies are kept apart by the code's own filter or not at all (lib/db.ts).
# The demo company's year of books sits beside every suite's, so a query that
# forgets its company comes back with the wrong numbers.
if [ "${CODE_LAYER_ONLY:-}" = 1 ]; then
  export APP_DATABASE_URL="$DATABASE_URL" ROW_LEVEL_SECURITY=off DATABASE_DRIVER=pg
  echo "— the code's layer alone: no row-level security"
fi
# A suite skips its database half when it sees no local database, which is
# right on a laptop without one and here would be a green run that checked
# nothing: with this set, a half that would be skipped fails (scripts/kit.ts).
export REQUIRE_DB=1
export BETTER_AUTH_SECRET="ci-$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"

echo "— new migrations wait for a lock only so long"
# docs/database.md → "Schema changes": a migration starts with SET lock_timeout, so an
# ALTER queued behind a long transaction fails the deploy instead of stalling
# every query behind it. Those before 20261014150000_ramp shipped without it
# and can't change now (R-L99).
missing=""
for f in prisma/migrations/*/migration.sql; do
  d=$(basename "$(dirname "$f")")
  # The statement itself, at the start of a line: a comment that mentions the
  # setting doesn't set it. A CREATE INDEX CONCURRENTLY is the one exception:
  # it must be its file's only statement, so it can't follow a SET.
  if [[ "$d" > "20261014150000_ramp" ]] && ! grep -Eq "^[[:space:]]*(SET lock_timeout|CREATE( UNIQUE)? INDEX CONCURRENTLY)" "$f"; then missing="$missing $d"; fi
done
if [ -n "$missing" ]; then
  echo "These migrations don't SET lock_timeout:$missing"
  exit 1
fi
echo "— migrations apply from empty"
pnpm -s exec prisma migrate deploy
echo "— and match schema.prisma"
pnpm -s exec prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma \
  --shadow-database-url "postgresql://books:books@127.0.0.1:$PORT/books_shadow" --exit-code
echo "— the seed runs"
pnpm -s run db:seed
# The banks' sandbox halves stay with `pnpm run verify:ramp` and
# verify:mercury run by hand: a laptop holding the credentials runs what CI
# runs, with no network in the way.
export RAMP_SANDBOX="" MERCURY_SANDBOX=""
# A free port for verify:auth's server: 3461, its default, may be another
# checkout's, and verify:auth refuses to start on a port in use.
VERIFY_AUTH_PORT=$(node -e "const s=require('net').createServer().listen(0,()=>{process.stdout.write(String(s.address().port));s.close()})")
export VERIFY_AUTH_PORT
SUITES="${SUITES:-rls ledger mcp oauth api receipts team notes mercury ramp simplefin company fiscal quickbooks movein classes statements tools invoices bills accrual inventory loans assets mileage recurring homeoffice demo reports ai auth}"
run_suite() {
  local suite=$1 out
  # The whole log on failure; just the tally when it passes.
  if out=$(pnpm -s run "verify:$suite" 2>&1); then
    echo "— verify:$suite: $(printf '%s\n' "$out" | grep -E '^[0-9]+ passed' | tail -1)"
  else
    printf '%s\n' "$out"
    echo "verify:$suite failed"
    exit 1
  fi
}
# verify:demo builds the demo company itself, so it goes before the one that
# keeps the rest company.
case " $SUITES " in *" demo "*) run_suite demo ;; esac
DEMO_COMPANY=1 pnpm -s run db:seed
for suite in $SUITES; do
  [ "$suite" = demo ] || run_suite "$suite"
done
