# Development

The database `rebase_books`, its roles `books` / `books_app`, the `rbk` cookie and token
prefix, and `factor` in infrastructure names come from earlier names of the product,
and are kept because renaming them breaks sessions and tokens.

## Stack

- **Next.js 16 (App Router, SSR)** — `app/` with a `(app)/` route group that needs a signed-in user, public `/login` and `/api/auth/*`, `/api/mcp` for AI assistants ([AI access](mcp.md)) and `/api/v1` for programs ([the REST API](api.md)).
- **Prisma + Postgres** — `rebase_books` on Postgres 16, owned by role `books`; the app connects as `books_app`. The app's containers hold no data. See [Database](database.md) and [Workspaces and row-level security](workspaces.md).
- **Better Auth** — sign in with Google or an email and a password; users and sessions in the same Postgres. See [Sign-in](sign-in.md).
- **shadcn/ui on Tailwind CSS 4** — every screen is built from `components/ui/*` and themed by CSS variables. See [UI](ui.md).

## Local dev

Two roles, as in production: `books` owns the tables and runs migrations,
`books_app` is what the app connects as. Row-level security only applies to
`books_app`, so running the app as `books` would hide every isolation bug — the
app refuses to (see [the guard](workspaces.md#the-guard)).

You need Node 22 and pnpm 9.15 (what CI and the Dockerfile use) and Docker. `pnpm run
verify:auth`, and `scripts/ciDbCheck.sh`, which runs it, also want `psql`, `python3`,
`curl`, `lsof`, `openssl` and `unzip` on the host.

```bash
docker run -d --name books-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=books -e POSTGRES_PASSWORD=books -e POSTGRES_DB=rebase_books postgres:16-alpine
until docker exec books-pg pg_isready -q -h localhost -U books; do sleep 1; done
docker exec books-pg psql -U books -d rebase_books \
  -c "CREATE ROLE books_app LOGIN PASSWORD 'books_app'" \
  -c "GRANT USAGE ON SCHEMA public TO books_app" \
  -c "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO books_app" \
  -c "ALTER DEFAULT PRIVILEGES FOR ROLE books IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO books_app" \
  -c "ALTER DATABASE rebase_books SET frac.disposable = 'on'"
cat >> .env <<'EOF'
DATABASE_URL="postgresql://books:books@localhost:55432/rebase_books"
APP_DATABASE_URL="postgresql://books_app:books_app@localhost:55432/rebase_books"
EOF
pnpm install
pnpm exec prisma migrate deploy
pnpm workspace create dev "Dev Co" you@example.com   # also seeds its chart of accounts
pnpm dev
```

Already have a `books-pg` from before workspaces? Run just the `docker exec` and add
`APP_DATABASE_URL` — `DATABASE_URL` keeps pointing at `books`.

The last line marks the database **disposable**: the `verify:*` suites that create and
delete workspaces run only against a localhost database that says so, since an SSH
tunnel to a production Postgres is localhost too. Never set it on a database you'd miss.
A suite reads the two URLs from the environment, so export them first
(`set -a; . ./.env; set +a`): without a local `APP_DATABASE_URL` it runs its pure half and
says the database half was skipped. Each URL a suite connects with is asked, over its own
connection, whether its database is disposable (`scripts/localOnly.ts`).

To load a dump (`pg_dump -Fc`) into a fresh `rebase_books`, restore it, then re-run
the `docker exec` grants above (schema grants and default privileges are per-database,
so a recreated database has none), take back the two that migrations took and set the
time zone one set — the dump's own record says those migrations already ran, so
`migrate deploy` won't again — and `pnpm exec prisma migrate deploy`. Use the container's `pg_restore`; Homebrew's may be
too old for the dump format:

```bash
docker exec books-pg psql -U books -d postgres \
  -c "DROP DATABASE rebase_books WITH (FORCE)" -c "CREATE DATABASE rebase_books"
docker exec -i books-pg pg_restore --no-owner --role=books -U books -d rebase_books < latest.dump
# …the docker exec grants above (the last of them marks the new database
# disposable again, or the verify:* suites refuse it), then:
docker exec books-pg psql -U books -d rebase_books \
  -c 'REVOKE ALL ON TABLE "_prisma_migrations" FROM books_app' \
  -c 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "ActivityEvent" FROM books_app' \
  -c "ALTER DATABASE rebase_books SET timezone TO 'UTC'"
```

With `DEV_AUTH_BYPASS=1` you then see every workspace in the dump.

Add `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) to `.env` too, and
`BOOKS_DATA_KEY` (same command) if you want bank tokens encrypted locally — without it
they are stored as typed ([Secrets at rest](database.md#secrets-at-rest)). `CRON_SECRET` is read
by `app/api/cron/sync/route.ts`; the rest of the keys are the `process.env.*` references
in `lib/`, and `.env.example` lists them.

`pnpm db:studio` opens Prisma Studio as `books`, with the `DATABASE_URL` from `.env` (or
the shell's, which wins): as `books_app`, row-level security shows it no ledger rows.

### Signing in locally

For everyday work, skip sign-in:

```bash
echo 'DEV_AUTH_BYPASS=1' >> .env && pnpm dev
```

`pnpm dev` listens on localhost only (`-H localhost` in `package.json`). Keep it that way:
with the bypass on, anyone who can reach the port is in.

Every request is then `dev@rebase.run` and the server logs a one-time warning. That
user is given a row and made an OWNER of **every** workspace, so a restored dump is
browsable and the workspace switcher testable. A real session still takes precedence,
so a genuine sign-in can be tried with the flag left on — with an email and password,
which needs nothing (without `RESEND_API_KEY` the create-account and set-password links
are printed in the dev server's log instead of mailed), or with an OAuth app registered for
`http://localhost:4500` and its keys in `.env` ([Sign-in](sign-in.md)).
`pnpm run verify:auth` exercises the real sign-in path without any of it. It makes a
database of its own beside yours and starts its own `next dev` on port 3461
(`VERIFY_AUTH_PORT`; it won't start on a port something else is using), building into `.next/verify-auth` (`NEXT_DIST_DIR` in
`next.config.ts`), so it can run while your `pnpm dev` does. CI runs it in `db-check`.

**This cannot be switched on in production.** `devAuthBypassEnabled()` in
`lib/auth/constants.ts` requires *both* `NODE_ENV !== "production"` and
`DEV_AUTH_BYPASS=1`; the container runs Next's standalone server (`node server.js`),
which forces `NODE_ENV=production`. Verified against a real `pnpm build && pnpm start` with the
flag explicitly set — every route still 307s to `/login`. Don't add the variable to
production's environment regardless.

## CI

`.github/workflows/deploy.yml`, on GitHub-hosted `ubuntu-latest` runners. Two jobs run
on every pull request and every push to `main`, in parallel:

- **`check`** — `tsc`, `check:workspace` (`scripts/checkWorkspaceFilters.ts`: raw SQL names the company on every ledger table), `check:actions` (`scripts/checkActionGuards.ts`: every export of a
  `"use server"` file reaches a `require…` guard from `lib/auth`, or is named there as an
  exception with its reason), `verify:wise`, `verify:categorize`, `verify:sync`,
  `verify:ramp`, `verify:mercury`, `verify:simplefin`, `verify:company`, `verify:fiscal`, `verify:quickbooks`, `verify:movein`, `verify:classes`, `verify:statements`, `verify:tools`, `verify:invoices`, `verify:bills`, `verify:accrual`, `verify:inventory`, `verify:loans`, `verify:assets`, `verify:mileage`, `verify:recurring`, `verify:homeoffice`, `verify:demo`, `verify:reports`, `verify:ai`, `verify:api`, `verify:receipts`, `verify:uploads`, `verify:referral`, `verify:db`, `plugin:package` (the ChatGPT plugin's skills still
  name tools the server has), `next build`, and `scripts/checkClientBundle.mjs` (no
  server code reached a browser chunk). The suites with a database half run their pure
  half here and say the other was skipped.
- **`db-check`** — `scripts/ciDbCheck.sh`: a throwaway Postgres in Docker, every new
  migration checked for a `lock_timeout`, all of them applied from empty and diffed
  against `schema.prisma`, the seed, then `verify:rls`, `ledger`, `mcp`, `api`, `oauth`, `team` and `notes`;
  the database halves of `verify:mercury`, `verify:ramp` and `verify:simplefin`, which play each bank's API
  in its documented shapes (their sandbox halves run only by hand). The script sets
  `REQUIRE_DB=1`, under which a suite that would skip its database half fails instead
  (`scripts/kit.ts`), so a changed host can't leave these green and unrun. Then `verify:company`'s, `verify:fiscal`'s, `verify:quickbooks`'s, `verify:movein`'s, `verify:classes`'s, `verify:statements`'s, `verify:tools`'s, `verify:invoices`'s, `verify:bills`'s, `verify:accrual`'s, `verify:inventory`'s, `verify:receipts`'s, `verify:loans`'s, `verify:assets`'s, `verify:mileage`'s, `verify:recurring`'s, `verify:homeoffice`'s, `verify:demo`'s, `verify:reports`'s and `verify:ai`'s (against a stand-in for Anthropic's API); and last
  `verify:auth`, the one suite over sign-in, the middleware, password reset, the
  wrong-password hold, invitations and sign-out: `next dev` against a database of its
  own on the same server, with Google and Resend stood in for. It runs on a
  laptop too, with Docker up and verify:auth's tools on the host ([Local
  dev](#local-dev)).

The **`deploy`** job runs only on a push to `main` of the Empty Spaces organisation's
own repository (its owner's ID is in the job's `if`, so a rename changes nothing), once
both pass: it builds the two images, runs `migrate`, rolls the app and smoke-tests the
live site. It assumes an AWS role over GitHub OIDC and takes its AWS identifiers from
repository secrets, so a fork runs the checks and never deploys, and the public logs mask
them. A push to `main` that changes only `*.md` or `docs/` skips the workflow, unless it
touches `plugin/` (the skills are checked).

`main` takes changes only through a pull request with `check` and `db-check` green, so
every pull request runs them, one that only touches docs included.
