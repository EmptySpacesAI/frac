# Database

`rebase_books` on Postgres 16, reachable only from the app's containers and what
runs the migrations and backups. `rebase_books` has `CONNECT` revoked from `PUBLIC`. A
serverless cluster that pauses when idle works, with the timeouts in
[Deploying](deploying.md).

Back it up with `pg_dump -Fc` as `books` (next section), somewhere that survives
deleting the database server. Restore a dump into any Postgres 16:
`pg_restore --no-owner -d <url> latest.dump`.

## Two roles: `books` and `books_app`

| Key | Role | Used by |
|---|---|---|
| `DATABASE_URL` | `books` — owns the tables, exempt from RLS | `prisma migrate deploy` (as Prisma's `directUrl`), the backup's `pg_dump`, `psql` |
| `APP_DATABASE_URL` | `books_app` — rows only, RLS applies | the app, the seed, `pnpm workspace`, `scripts/*` |

A `pg_dump` as `books_app` would fail on the RLS policies, hence the owner for backups.
Both URLs take the same TLS query string (next section). `APP_DATABASE_URL` should also
carry `&connection_limit=10`: Prisma's default pool is `num_cpus*2+1`, and a dashboard
load runs several transactions at once (the app warns at startup when it is missing).
One request runs at most four scoped queries at a time, the rest waiting their turn
(`workspaceDb` in `lib/db.ts`), so one page can't take the whole pool; and a `$tx` waits
up to 10 s for a connection unless it says otherwise.
The app's environment never gets `DATABASE_URL`; only the migration, one-off
commands and the backup do.

One-time setup, as the server's master user (then, to move existing books in, a
`pg_restore --no-owner --role=books`):

```sql
CREATE ROLE books LOGIN PASSWORD '<generate>';
CREATE ROLE books_app LOGIN PASSWORD '<generate>';
GRANT books TO CURRENT_USER WITH SET TRUE;   -- PG16: else CREATE DATABASE … OWNER books fails
CREATE DATABASE rebase_books OWNER books;
REVOKE ALL ON DATABASE rebase_books FROM PUBLIC;
GRANT CONNECT ON DATABASE rebase_books TO books_app;
\c rebase_books
SET ROLE books;
GRANT USAGE ON SCHEMA public TO books_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO books_app;
ALTER DEFAULT PRIVILEGES FOR ROLE books IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO books_app;
-- What migrations 20261014121000 and 20261027121000 took back from books_app. After
-- a restore the dump's _prisma_migrations says they ran, so they won't run again:
REVOKE ALL ON TABLE "_prisma_migrations" FROM books_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "ActivityEvent" FROM books_app;
-- Nor does 20261027124000: a dump doesn't carry a database's settings, and raw
-- now() is only UTC where the database says so.
ALTER DATABASE rebase_books SET timezone TO 'UTC';
```

The default privileges mean tables created by later migrations (which run as `books`)
are granted automatically.

## `DATABASE_URL` and TLS — read before touching

```
postgresql://books:<pw>@<host>:5432/rebase_books?sslmode=require&sslcert=/etc/ssl/certs/rds-root.pem&sslaccept=strict
```

(`APP_DATABASE_URL` adds `&connection_limit=10&pool_timeout=45&connect_timeout=40`;
the timeouts are for a database that pauses, [Deploying](deploying.md).)

That query string is **Prisma 5's dialect, not libpq's**, and every part of it was
learned the hard way on 2026-09-29. `sslcert` is the CA (Prisma ignores `sslrootcert`);
without `sslaccept=strict` Prisma accepts *any* certificate; and it reads only the first
certificate in a file, so `rds-root.pem` is the single us-east-1 root the `Dockerfile`
extracts from AWS's bundle ([The database's CA](deploying.md#the-databases-ca)). The `Dockerfile`
comment has the details. `psql`/`pg_dump` read `sslcert` as a *client* certificate, so
they need the part before `?` plus `?sslmode=verify-full&sslrootcert=<the CA bundle>`.

To rotate either password: `ALTER ROLE <role> PASSWORD ...` as the server's master
user, update the URL in the environment, then restart the app (a running container
keeps the old one).

## Secrets at rest

The bank tokens and the Ramp client secret in `WorkspaceSettings` are encrypted with AES-256-GCM under
`BOOKS_DATA_KEY` (`lib/crypto.ts`, applied at the `lib/settings.ts` boundary) — they
can move money, and a dump carries them wherever it is copied and onto every laptop
that restores it. Generate and install the key once:

```bash
openssl rand -base64 32          # → BOOKS_DATA_KEY in the app's environment; restart it
pnpm tsx scripts/encryptSecrets.ts   # from the migrate image: re-writes stored tokens encrypted
```

A contractor's taxpayer number and the company's own (`TaxParty.tinSealed`,
[1099s](bookkeeping.md#the-books-beyond-the-feeds)) are sealed the same way, bound to the company and
the row. There is no plaintext period for those: without the key the app refuses to
store one, in development too, and a `CHECK` refuses anything that isn't `enc:v2:…`.

A value stored before the key existed is plaintext and stays readable (a warning is
logged once while a key is set); a value is written encrypted whenever the key is set —
`enc:v2:…`, bound to its company and field as GCM's additional data, so a ciphertext
copied into another row doesn't open. Older `enc:v1:…` values (unbound) still read;
`encryptSecrets.ts` rewrites them as v2. With no key in production the
server logs a loud warning at startup and carries on, but refuses to save a bank
credential until the key is back. Keep a copy of the key somewhere other than the
environment: without it the encrypted tokens are unreadable and have to be re-pasted
from the banks, and the taxpayer numbers typed in again.

## Schema changes

Migrations live in `prisma/migrations/`. Make a change with `pnpm run db:migrate`
(`prisma migrate dev`) against a local Postgres and commit the generated folder — then
check it for anything touching a ledger table, since the generator knows nothing about
the RLS policies, composite keys with a partial `ON DELETE SET NULL`, or `CHECK`
constraints ([Adding a ledger model](workspaces.md#adding-a-ledger-model)) — several migrations
here are hand-written for that reason. A renamed model comes out as drop-and-create;
hand-edit it into a rename if the table has data. On every deploy the `migrate`
image runs `prisma migrate deploy` as `books` — which applies committed
migrations and nothing else; it never diffs or drops on its own — then the seed as
`books_app`, and the app rolls only once that exits 0. The seed is
idempotent (`createMany … skipDuplicates` on the per-workspace code): it adds the
reserved accounts and any default newer than the company's `chartVersion` (a default
the founder deleted stays deleted — bump `CHART_VERSION` in `lib/workspaces.ts` when
adding one), plus a missing `WorkspaceSettings` row, and never touches existing data
— nor reads the bank tokens, so the `migrate` container needs no `BOOKS_DATA_KEY`.

**The old release runs against the new schema** for the length of the roll, and for
good if the new release is rolled back: migrations run first and are never undone.
So a migration must be **backward-compatible** with the code that is live — expand
(add the column, nullable or with a default; deploy), then contract (drop the old one)
in a later push. Rolling back the app is deploying the previous `runner` image again;
rolling back a migration is a hand-written one. Four more traps for a hand-written
migration: start it with `SET lock_timeout = '5s';` so an `ALTER` queued behind a long
transaction fails the deploy instead of stalling every query (`ciDbCheck.sh` refuses a
new migration whose statements don't begin with it; a comment that names it doesn't
count); a `CREATE INDEX
CONCURRENTLY` must be alone in its own migration (Prisma runs each file as one
transaction), which makes it the one file with no `SET` before it; a constraint added
`NOT VALID` gets its `VALIDATE CONSTRAINT` in **its own later migration**, as
`20261027123000_validate_checks` does — in the same file the `ALTER` that added it
still holds its `ACCESS EXCLUSIVE` lock until the file commits, so the validating scan
blocks every read and write of the table for as long as it takes, and `lock_timeout`
limits only waiting for a lock, not holding one (three earlier migrations validate in
the file that adds; don't copy them); and a new sequence needs `GRANT USAGE, SELECT ON SEQUENCE … TO
books_app` (the default privileges cover tables only). `DATABASE_URL`, which `migrate
deploy` uses, should carry `connect_timeout=40` like `APP_DATABASE_URL`: the migration
is often the first connection to a paused cluster.

A **new ledger table** is safe on that count only with its policy in the same migration.
The release that is live doesn't list it in `TENANT_TABLES`, and its startup guard
(`lib/db.ts → rlsProblems`) refuses to serve any books while a table with a `workspaceId`
isn't isolated. One with RLS on and the workspace policy is let through as the next
release's; `verify:rls` is what fails on a table nobody listed.

**A failed migration blocks every deploy after it.** `migrate deploy` records it as
failed in `_prisma_migrations` and from then on refuses to start (`P3009`) — the
expected outcome of a `lock_timeout`. Its transaction rolled back, so none of it is in
the database: find its name in the migrate step's output, mark it rolled back, and
deploy again, which applies it afresh:

```bash
pnpm exec prisma migrate resolve --rolled-back 20261027120000_example
```

Run that from the failed deploy's `migrate` image — it has the migration, and it
connects as `books` — not from an older one. A migration that is not one transaction —
`CREATE INDEX CONCURRENTLY` — can fail halfway: drop what it left (an `INVALID` index)
before resolving.

Before a destructive migration (drop, rename, type narrowing), take a dump first
(`pg_dump -Fc` as `books`).

## Re-running the seed by hand

To run the seed outside a deploy (e.g. after adding a new default account to `DEFAULT_ACCOUNTS` in `lib/workspaces.ts`):

```bash
pnpm run db:seed
```

In production, run it from the `migrate` image ([Deploying](deploying.md)).
