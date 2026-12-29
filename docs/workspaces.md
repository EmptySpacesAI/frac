# Workspaces and row-level security

A **workspace** is one company's books. `Workspace`, `Membership` (user ↔ workspace,
role `OWNER` | `ACCOUNTANT` | `MEMBER` | `VIEWER`), `Invitation` and `User` are global. Every ledger table —
`Account`, `JournalEntry`, `JournalLine`, `Transaction`, the invoices, bills, receipts and the rest, down to
`WorkspaceSettings` (the bank tokens); `TENANT_TABLES` in `lib/db.ts` is the list, kept there and not
here — has a `workspaceId`, and two layers, each enough on its own, decide which rows a request can see.

## Two layers

1. **The code names the company on every query.** `workspaceDb(id)` adds `workspaceId` to the
   `where` of every read, change and delete and to every new row (`withinWorkspace` in
   `lib/db.ts`), and refuses a row that names another company. SQL written by hand carries
   `"workspaceId" = current_workspace_id()` on each ledger table it touches;
   `pnpm run check:workspace` fails on one that doesn't. `systemDb` refuses a ledger table
   unless the call names the company.
2. **Postgres holds the same line** with a row-level-security policy on every ledger table,
   for the app's own role (`books_app`).

`ROW_LEVEL_SECURITY=off` lets the app run on the first alone, for a Postgres that offers one
login which the policies don't bind; on [AWS Amplify](amplify.md), which is one, the app
does so by itself. Leave it unset anywhere the second role is possible.
`scripts/ciDbCheck.sh` runs every suite both ways: `CODE_LAYER_ONLY=1` connects as the
tables' owner, on the driver and the Postgres version Amplify uses, with a second
company's year of books beside each suite's.

Roles are defined in `lib/roles.ts` and enforced in `lib/auth/workspace.ts` —
`requireRenderedOwner`, `requireRenderedCloser`, and `requireEditor` for anything that
changes the books — and, for assistants, by each MCP tool's kind (`lib/mcp/shared.ts`:
the closing tools, and a viewer's token is read-only) and in `lib/apiTokens.ts` (an owner
sees every member's connections). Owners rename the company, manage the team,
connect and disconnect banks, turn AI on or off, and download the 1099 file. Closing and
reopening the books, and moving books in from another tool, are theirs and an accountant's.
Everything in the books themselves — categorising, matching, adding, syncing — is every
member's; a viewer reads them and changes nothing.

How a request gets its books:

1. `requireWorkspace()` (`lib/auth/workspace.ts`) — first call in every page and
   server action touching the ledger, in place of `requireSession()`. It re-checks
   membership in the database on every request, picks the workspace from the
   `rbk_workspace` cookie (falling back to the oldest company they created, then their
   oldest membership; a cookie for a
   workspace you're not in is ignored), and returns `db`.
2. `db` is `workspaceDb(id)` (`lib/db.ts`): every operation runs in its own short
   transaction that first does `set_config('app.workspace_id', id, true)`. The
   setting dies with the transaction, so it can't leak to the next request on a
   pooled connection. `db.$tx(fn)` is the interactive-transaction form; `db` has no
   `$transaction`, on purpose.
3. Each ledger table's policy (`prisma/migrations/20260929180000_workspaces`, and
   each later table's own migration; the list is `TENANT_TABLES` in `lib/db.ts`) shows and accepts a row only
   when `workspaceId = current_workspace_id()`. `workspaceId` defaults to the same
   function, so inserts never name a workspace.

What that buys, all checked by `pnpm run verify:rls`:

- **A forgotten filter fails closed.** `systemDb` refuses the query, and for a raw one
  outside `db` the policies match no row: the answer is never "everyone's".
  `rebuildJournalEntries` (`lib/rebuild.ts`) deletes by id, but a forgotten where
  would still take only the workspace's own rows, because RLS says so.
- **No cross-workspace references.** Foreign-key checks bypass RLS, so every key
  from one ledger row to another — `JournalLine` → account and entry,
  `CategoryRule`, `BudgetLine` and `AiSuggestion` → account, `Transaction` → entry, `JournalEntry` → the entry it
  reverses, `Document` → transaction, `DocumentContent` → document,
  `Transaction` → its class and location, `TransactionTag` → transaction and tag,
  `StatementReconciliation` → account, `StatementLine` → its statement — is composite
  `(workspaceId, id)`: a row can't be pointed at another
  workspace's even with a guessed id from a server action.
- **No forged workspaceIds.** Writing a row stamped with another workspace fails
  the policy's `WITH CHECK`.
- **The activity log is append-only.** `books_app` may read and add `ActivityEvent`
  rows, not change or delete them (`20261027121000_activity_append_only`); deleting a
  company still empties it, since a foreign key's cascade runs as the table's owner. The
  code refuses the change as well.

`systemDb` is for the global tables only — auth, API tokens, the cron loop, `pnpm workspace`.

One pair of global tables is written through a company's own client: the AI day counts for a
person and for the whole server (`AiUserUsage`, `AiServerUsage`; no `workspaceId`, so no
policy and no entry in either list below). `lib/ai/usage.ts` counts a call against them in
the same transaction as the company's `AiUsage`, so the three move together.

## The guard

Superusers, `BYPASSRLS` roles and the **table owner** skip RLS entirely — the
policies are `ENABLE`d, not `FORCE`d, so migrations and the nightly `pg_dump` can run
as the owner. Connected as any of those, isolation silently disappears. So before the
first scoped query, `assertRlsInForce()` checks who the app is connected as and
fails every ledger query with an explanation if RLS wouldn't apply. It also reads the
catalog for every table with a `workspaceId` column. A listed one must have its policy
and no other: a second policy that lets every row through fails. One in neither
`TENANT_TABLES` nor `GLOBAL_TABLES_WITH_WORKSPACE` (both lists are in `lib/db.ts`; the
second is the global tables that carry a `workspaceId` anyway, read through `systemDb`
by design: `Membership`, `Invitation`, `ApiToken`, `OAuthCode` and `InvoiceLink`) is a
ledger table nobody listed: it fails too, unless it already has the workspace policy,
which is the next release's table seen by this one. If books
is down with *"Row-level security would not isolate workspaces"*, `APP_DATABASE_URL` is
pointing at the wrong role, or a migration added a table that step 4 below missed.

## Adding a ledger model

1. Give it `workspaceId String @default(dbgenerated("current_workspace_id()"))`
   and a relation to `Workspace` (see the schema header).
2. In its migration, by hand — Prisma doesn't manage policies and `migrate diff`
   will never mention them: `ENABLE ROW LEVEL SECURITY` and a `workspace_isolation`
   policy copied from the existing ones.
3. If users can choose what it references, make that foreign key composite.
4. Add it to `TENANT_TABLES` in `lib/db.ts` and to `TenantDb`, and extend
   `scripts/verifyRls.ts`. The list is also what puts the code's filter on it.

## The demo company

`/demo` opens a made-up café's books to anyone, with no account: the hosted app links
to it from `/login`. It is one workspace flagged `Workspace.isDemo` (a partial unique
index allows one), built by the seed when `DEMO_COMPANY=1` (`lib/demoCompany.ts`: twelve
months ending yesterday, rebuilt once its last day is a week old, so a deploy keeps it
current). A copy you host yourself has none unless you set that variable for the seed.
`/login` is also the health check, so it looks for the company only on a browser's page
load and remembers a yes: a health check never keeps a pausing database awake.

A visitor has no session and no user. `/demo` sets a cookie that says only "show me the
demo", and `requireWorkspace()` answers it, for someone not signed in, with that one
company as a viewer whose context says `demo`. `requireEditor()` and the
`requireRendered*` helpers refuse a demo visitor everything, including what a real
viewer may still do (an API token, leaving); the exports refuse too, since one runs per
company at a time. Whatever asks for a signed-in person (a new company, an account, an
invitation, connecting an assistant) sends them to `/login`, and a real session always
wins over the cookie. The company's owner is a disabled placeholder at an address nobody
has. `verify:demo` covers the data, and `verify:auth` what a visitor can and can't reach.

## One person, several companies

Someone in two or more companies gets a **Clients** page (`/clients`, first in the sidebar),
for an accountant keeping the books of several: what each has to review, when its banks last
synced or which one has a problem, and the date it is closed through, with one click into
each. `clientCompanies` (`lib/clients.ts`) reads the person's own memberships and then asks
each company through its own `workspaceDb`, two at a time on one connection each, so no query spans two companies; a company whose figures can't be read says so on its row.
`verify:team` covers it.

## Managing workspaces

Self-serve, in the UI ("company" there; "workspace" in the code): a new sign-in
creates one on `/welcome` (or joins one they were invited to), the sidebar switcher
adds another (`/companies/new`, at most 10 per creator, and no more than 10 made by one person in any 24 hours, deleted ones included: `CompanyCreation`), and **Team** invites and
removes people, changes their role, and lets anyone leave. **Accountant**
(`ACCOUNTANT`) is for a CPA or a bookkeeper: a member who also closes and reopens the
books. **View only** (`VIEWER`) is for an advisor or a board member: every page and
download but the 1099 file (whole taxpayer numbers: an owner's alone), no change — server actions call `requireEditor()` or a `requireRendered*`
helper, which refuse a viewer; uploads refuse too; and a viewer's API or OAuth token only
ever reads, whatever it was made with. Only an `OWNER` can
manage the company and its team, and the last owner can't be removed, demoted or
leave — they delete the company instead (Settings → General → Delete company, with
its name typed back; `deleteWorkspace` in `lib/workspaces.ts`). When an owner is removed,
leaves, deletes their account or stops being one, the invitations they sent and nobody has accepted are withdrawn. Anyone can delete their
own account from the user menu (email typed back; refused while they're a company's only
owner — `deleteUserAccount`), and Year-end downloads everything since the books began as
one ZIP (`year=all`). The CLI does the same things for support, plus disabling a user
everywhere. The app image has no pnpm or scripts, so in production the command line
runs from the `migrate` image, however the host runs a one-off command
([Deploying](deploying.md)):

```bash
pnpm workspace list
pnpm workspace create acme "Acme Inc" founder@acme.com   # seeds the default chart
pnpm workspace add-member acme teammate@acme.com [--owner | --accountant | --viewer]
pnpm workspace remove-member acme teammate@acme.com     # or withdraws their invitation
pnpm workspace disable someone@acme.com                 # every workspace, every session
pnpm workspace enable someone@acme.com
```

Both take anyone's email and write an `Invitation`; the person joins when they
accept it (on `/welcome`, or from the banner in the app if they already use Frac).
`list` shows pending ones as `(MEMBER, invited)`. `add-member` on someone who is
already a member changes their role. Someone signed in with no membership lands on
`/welcome`; someone with several lands in the one they created, or else the oldest.

**Someone's email changes** (their company moves domain): there's no command.
Better Auth never rewrites `User.email` at sign-in, and a Google identity not yet
linked to a user is matched by email — so the new address gets a second, empty user
on `/welcome`. Update `User.email` in place; if they already signed in with the new
address, first move that duplicate's `AuthAccount` row onto the original user and
delete the duplicate.

A company's chart of accounts comes from `chartFor` in `lib/workspaces.ts`: its
business type's and industry's ([bookkeeping.md](bookkeeping.md#what-kind-of-business-it-is)),
or `DEFAULT_ACCOUNTS` for a company that has no business type. The
seed on every deploy (the `migrate` image) tops each workspace up with any code it's missing
(never changing existing accounts). Company-specific accounts — a founder's equity
line, a named customer's revenue — belong in that company's workspace, not in the
template.

Deleting a workspace takes two steps: delete its `JournalLine` rows (scoped), then
the `Workspace` row, which cascades to the rest. A single `DELETE` is refused while
it still has lines. That's on purpose.
