# On AWS Amplify

The hosted copy, `my.usefrac.app`, runs on AWS Amplify (`aws amplifygen3`, AWS CLI 2.44 or
later) with the Postgres Amplify gives the app: no containers, no load balancer, no
database server to look after. `amplify.jsonc` is its configuration. To host Frac
anywhere else, use the images ([Deploying](deploying.md)).

## What differs there

- **One database login.** `amplify_admin` owns the tables, so row-level security doesn't
  bind it: companies are kept apart by the code's own layer
  ([Two layers](workspaces.md#two-layers)). `lib/amplify.ts` is how the app knows.
- **The password is a token** good for an hour. `driver()` in `lib/db.ts` asks for the
  current one with each new connection, through node-postgres. `lib/pgPool.ts` checks a
  connection that has sat unused, because the host freezes the process between requests.
- **Migrations are files in `migrations/`**, applied by the deploy, each in a transaction.
  Prisma's folder stays the source: `pnpm amplify:migrations` writes that one from it, and
  it is not committed. Write migrations as always ([Schema changes](database.md#schema-changes)).
- **A request can be 6 MB.** `NEXT_PUBLIC_MAX_FILE_MB=5` makes every upload say so first
  (`lib/fileLimit.ts`); a photo over it is shrunk in the browser.
- **The firewall reads what is posted, and can't be told what to skip.** It takes the metadata
  in an ordinary PDF (`xmlns:x="adobe:ns:meta/"`) for cross-site scripting and answers 403
  before the app is reached (rule `CrossSiteScripting_BODY`, seen 2026-12-30). So a file goes
  from the browser to a private S3 bucket, and the app reads it from there and deletes it
  (`lib/uploadStore.ts`, [The uploads bucket](#the-uploads-bucket)). What it refuses is
  logged in `/aws/amplifygen3/frac/production/waf`.
- **Work after the answer stops at about two minutes** (measured 2026-12-29). A sync or an
  import that outlasts it is cut off; run again, three minutes later at most
  (`LEASE_MINUTES` in `lib/syncWorkspace.ts`), it skips what is already in.
- **The visitor's address** comes in `cloudfront-viewer-address`; the last
  `X-Forwarded-For` hop is Amplify's own (`clientIp` in `lib/oauthHttp.ts`).
- **Rate limits count per instance** (`lib/slidingWindow.ts`), and Amplify may run several.
- **Amplify's own sign-in is off**, and its public data API reads nothing: no table is
  granted to the API's roles. Never `GRANT` one to `anon` or `authenticated`.

## Deploying

A push to `main` deploys, once the checks pass (`.github/workflows/deploy.yml`). By hand,
with credentials for the account, what is committed goes up:

```bash
bash scripts/amplifyDeploy.sh preview       # or production
```

A failed migration or build leaves the last release serving. To go back a release:
`aws amplifygen3 rollback --app frac --env production` (the migrations stay).

The variables in [Deploying](deploying.md) are set on the app, except the two database
URLs, which it doesn't have. A change takes effect with the next deploy, and a secret
can't be read back, so keep a copy:

```bash
aws amplifygen3 var set BETTER_AUTH_SECRET --secret --app frac --env production   # asks for the value
```

A command against the database, as the app connects to it:

```bash
bash scripts/onAmplify.sh production pnpm workspace list
aws amplifygen3 db query 'select count(*) from "Workspace"' --app frac --env production
```

From far away each query is a round trip, so a long job (the demo's seed) takes minutes
from a laptop and seconds from CI.

## The uploads bucket

One for each environment, `usefrac-uploads-preview` and `usefrac-uploads-production`: no public
access, https only, `POST` from the app's own origin and no other (CORS), and a lifecycle rule
that deletes anything a day old. A file is there for the seconds between the two requests.
It is connected as an integration, which gives the app's role the bucket and the app
`UPLOADS_BUCKET_NAME` and `UPLOADS_BUCKET_REGION` at the next deploy:

```bash
aws amplifygen3 integration connect s3 --name frac-uploads-production --id usefrac-uploads-production \
  --prefix UPLOADS --app frac --env production
```

The build reads them too, for the one other origin the pages may reach (`connect-src` in
`next.config.ts`).

## The free plan

- The database sleeps after 5 quiet minutes and wakes by itself; after 7 days with no use
  at all it stops until `aws amplifygen3 backend resume --app frac`. The twice-daily sync
  keeps it from that.
- It has 100 hours of compute a month, and past them it stops until the next. So nothing
  may keep it awake: no health check that queries it, no session left open.
- It holds 1 GB and stops when full, so files are refused at 750 MB (`makeRoom` in
  `lib/documents.ts`).
- `aws amplifygen3-api get-branch --app-name frac --environment-name production --branch-name production`
  says how much of each is used (`DatabaseUsage`).
- **It can't be restored to a point in time.** The only backup is one you take: run
  `pg_dump -n public` on a schedule, with the login from `aws amplifygen3 db token`, and
  keep it somewhere else. The [scheduled sync](deploying.md#scheduled-sync) needs a
  schedule of its own too.
