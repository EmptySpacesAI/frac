# Deploying

Frac is two container images and a Postgres 16. Nothing in the app depends on where they
run but the database's CA ([below](#the-databases-ca)). The hosted instance runs without
the images, on [AWS Amplify](amplify.md).

The `Dockerfile` builds both images:

- **`runner`** serves the app: Next's standalone output (`output: "standalone"` in
  `next.config.ts`), no devDependencies and no build tools, running as `node`, with
  `node server.js` as PID 1 so a deploy's SIGTERM drains in-flight requests. It listens
  on **3333** by default (`PORT`) and sets `KEEP_ALIVE_TIMEOUT=65000`: Node's own 5 s
  would close connections a load balancer (60 s idle) still reuses, which it answers
  with a 502. `TZ=UTC` must stay — dates are stored at UTC midnight and formatted as
  UTC. Its health check is `GET /login`. The `GIT_SHA` build arg is served by
  `/api/version`, so a deploy can check which commit is live.
- **`migrate`** runs `prisma migrate deploy` as the owner role (`DATABASE_URL`), then
  the seed as the app role (`APP_DATABASE_URL`), and exits. It has pnpm, tsx and
  `scripts/`, which the runner doesn't, so it is also where production's one-off
  commands run — `pnpm workspace …`, the seed, `scripts/rebuild.ts`,
  `scripts/encryptSecrets.ts` — however the host runs a one-off container. The two
  that rewrite a company's books (`rebuild.ts`, `recategorize.ts`) say which database
  they are pointed at, and anywhere but a local one want `--yes` after the slug.

A deploy is **migrate → seed → roll**: run the new `migrate` image to completion, and
roll the app onto the new `runner` only if it exited 0. **A failed migration or seed
stops the deploy with the old release still serving.** The old release then runs
against the new schema for the length of the roll, which is why a migration must be
backward-compatible ([Schema changes](database.md#schema-changes)).

| Variable | |
|---|---|
| `APP_DATABASE_URL` | Role `books_app`, so row-level security applies: the app, the seed, `pnpm workspace`, `scripts/*`. Carries the TLS flags and `&connection_limit=10&pool_timeout=45&connect_timeout=40` ([Two roles](database.md#two-roles-books-and-books_app)) |
| `DATABASE_URL` | Role `books`, the table owner, exempt from RLS: only `migrate`, one-off commands and backups. Never in the app's environment |
| `BETTER_AUTH_SECRET` | **Required.** `openssl rand -base64 32`. Signs session cookies and encrypts provider tokens; changing it signs everyone out |
| `APP_BASE_URL` | **Required: the exact public https origin**, e.g. `https://my.usefrac.app` |
| `BOOKS_DATA_KEY` | `openssl rand -base64 32`. Encrypts the bank tokens at rest ([Secrets at rest](database.md#secrets-at-rest)); keep a copy |
| `DEMO_COMPANY` | `1` for the seed only (the `migrate` image): builds and keeps current the demo company anyone can open at `/demo` ([The demo company](workspaces.md#the-demo-company)). Unset: no demo |
| `CRON_SECRET` | Bearer token for `POST /api/cron/sync` ([Scheduled sync](#scheduled-sync)) |
| `OPENAI_APPS_CHALLENGE_TOKEN` | Only while a ChatGPT plugin submission verifies the host ([ChatGPT plugin](chatgpt-plugin.md)); unset otherwise |
| `ANTHROPIC_API_KEY` | Optional: turns on the AI features ([AI](ai.md)). Without it the app has none and says nothing of them. With it, each company's owner still has to turn AI on in Settings |
| `AI_MODEL`, `AI_DAILY_CALLS`, `AI_DAILY_TOKENS` | Optional: the model (default `claude-opus-5-5`), and what one company may use in a day (default 200 calls, 500,000 tokens) ([What it costs](ai.md#what-it-costs)) |
| `AI_USER_DAILY_CALLS`, `AI_USER_DAILY_TOKENS`, `AI_SERVER_DAILY_CALLS`, `AI_SERVER_DAILY_TOKENS` | Optional: what one person may use in a day over all their companies (default 600 calls, 1,500,000 tokens), and what the whole server may (default 10,000 calls, 25,000,000 tokens) ([What it costs](ai.md#what-it-costs)) |
| `RESEND_API_KEY`, `EMAIL_FROM` | Mail the create-account and set-password links; without the key `/login` offers neither. `EMAIL_FROM` must be on the domain verified in Resend — the default is Frac's own |
| `UPLOADS_BUCKET_NAME`, `UPLOADS_BUCKET_REGION` | Only behind a firewall that refuses files in a request, as Amplify's does: an S3 bucket the browser sends them to first, set at build time too ([The uploads bucket](amplify.md#the-uploads-bucket)). Unset, files are posted to the app |
| `GOOGLE_CLIENT_ID` / `_SECRET` | The Google button appears only when both keys are set ([Setting up Google](sign-in.md#setting-up-google)) |

`instrumentation.ts` checks them when the server starts in production. It **refuses to
start** without `APP_DATABASE_URL`, or with an `APP_BASE_URL` that isn't an `https://`
origin (`http://localhost` is allowed against a local database, to try a build) — and,
against a database that isn't local, without `BETTER_AUTH_SECRET` (otherwise the site
loads and every sign-in fails with a 500), with a `BOOKS_DATA_KEY` that isn't 32 bytes, or with
either database URL missing the TLS flags. It warns and carries on without
`BOOKS_DATA_KEY` (no bank credential can be saved until it's back), without
`RESEND_API_KEY`, or without a `connection_limit`. So a misconfigured release never
turns healthy, and a deploy that checks which release is serving fails rather than
serves it. The hosted deploy makes that check (the smoke test in
`.github/workflows/deploy.yml`); traffic has moved by then, so when it fails the
workflow puts the previous release back before it goes red. The migrations
stay, which is what backward-compatible is for. `DEV_AUTH_BYPASS` can't be on in production
([Signing in locally](development.md#signing-in-locally)). A new `process.env.X` in `lib/` has to
reach production's environment too; a running container keeps the values it started
with.

What the hosted instance taught, and holds for any host:

- **A database that pauses.** A serverless Postgres that scales to zero (Aurora
  Serverless v2 at 0 ACU) makes the next connection wait while it resumes — ~15 s,
  30 s+ after a day asleep. `connect_timeout=40&pool_timeout=45` on the URLs keeps that
  wait from failing the request, or the migration, which is often the first connection
  after a quiet spell. It pauses only with **no open connection**, and Prisma's pool
  never closes idle ones by itself (`max_idle_connection_lifetime` in the URL made no
  difference), so `lib/db.ts` disconnects the client after two quiet minutes. Anything
  that holds a connection open (a `psql` session) keeps it awake and billing.
- **The load balancer's idle timeout.** Behind one with a 60 s idle timeout, Node's
  keep-alive must outlast it (`KEEP_ALIVE_TIMEOUT` above), and a request that sends
  nothing for 60 s is cut: a long **Sync** shows an error while it finishes server-side.
- **Only the load balancer may reach the app port.** The sign-in rate limits read the
  client's address from `X-Forwarded-For`, trusting the private ranges a load
  balancer's nodes live in (`advanced.ipAddress.trustedProxies` in
  `lib/auth/server.ts`), and the session cookies are https-only. Anyone who can reach
  3333 directly talks plain http with an `X-Forwarded-For` of their choosing. Admit the
  port from the load balancer alone; a CDN put in front needs its ranges added there.
- **`APP_BASE_URL` is load-bearing.** Better Auth builds the OAuth redirect URIs from
  it, and Google refuses one that isn't registered. `BRAND.url`'s fallback in
  `lib/brand.ts` must match it: the prerendered pages' metadata (the social card's
address, `metadataBase` in `app/layout.tsx`) says that one.

## The database's CA

The `certs` stage of the `Dockerfile` puts one CA at `/etc/ssl/certs/rds-root.pem` —
the Amazon RDS us-east-1 root, pinned by its SHA-256 — and both URLs name it in
`sslcert` ([`DATABASE_URL` and TLS](database.md#database_url-and-tls--read-before-touching)).
Production refuses a database URL without those flags unless its host is `localhost`,
`127.0.0.1` or `host.docker.internal`, so a database anywhere else needs TLS and its
own CA there: change that stage.

## Scheduled sync

`POST /api/cron/sync` polls Brex + Ramp + Mercury + Meow + Wise + SimpleFIN for every workspace so the ledger stays
current without anyone pressing **Sync all** in Integrations. It answers `202` at once
and syncs in the background, two workspaces at a time, the one synced longest ago first, skipping those with no bank
connected and nothing to book by its date ([recurring entries](bookkeeping.md#recurring-entries), depreciation), nobody left in them, or nobody signed in and no assistant calling for 90
days (the next sign-in resumes them): one log line per workspace (`[cron] <slug>: …`) and a
summary (`[cron] done in …`) in the app's log, and each bank's last attempt and
problem on its Integrations row and the Overview (`WorkspaceSettings.*LastAttemptAt`,
`*LastError`). A sync of a workspace holds a lease (`WorkspaceSettings.syncingSince`,
stale after 15 minutes, renewed every 5 — 3 and 1 on [Amplify](amplify.md) — while the sync runs and released only by the
sync holding it), so the button, an assistant, the schedule and the ops scripts
don't overlap on one company — unless a sync stalls past 15 minutes without renewing,
when the next one may take the lease over it. Each bank's credentials are read again,
under the lease, just before that bank syncs, so one disconnected while an earlier
bank synced is skipped. It is protected by a shared bearer token, `CRON_SECRET`
(`verify:sync` checks the refusals — no secret configured, no header, a wrong token —
and that the right one is let through).

Something outside the app has to call it; the hosted instance does at 00:00 and 12:00
UTC:

```bash
curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_BASE_URL/api/cron/sync"   # 202
```

**Whatever calls it is invisible to this repo and to CI.** Nothing goes red when it
stops — the numbers just quietly go stale, and the docs go on claiming it works. When
the app moves, move the schedule with it and check that it fires (a `202`, then
`[cron]` lines in the app's log).
