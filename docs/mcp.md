# AI access (MCP)

The web app is one client of the books; a customer's own AI assistant is another.
`/api/mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server, so
Claude Code, Cursor or anything else that speaks MCP can read a company's books and
keep them — categorise what the rules left over, match transfers, write the entry a
bank feed can't carry, answer "what's our runway". **No tool here calls a
model**: the assistant is the customer's, and every tool is the same deterministic
bookkeeping the pages run. Frac's own AI, off until an owner turns it on, is
[another page](ai.md); its chat reads through these same tools, the read-only ones named
in `lib/ai/chat.ts`.

**Connecting, with OAuth** — what claude.ai, ChatGPT, Claude Code and Cursor do. Give
the app the address and nothing else:

```bash
claude mcp add --transport http frac https://my.usefrac.app/api/mcp
```

(in claude.ai: Settings → Connectors → Add custom connector, same URL). The app's first
request is refused with a pointer to the OAuth metadata; it registers itself, opens
`/oauth/authorize` in the browser, where the person signs in and picks the company and
*Read only* or *Read & write*, and the app comes back with tokens. See
[OAuth](#oauth) below.

**Connecting, with a token** — for a client that can't do OAuth. **MCP** in the
sidebar → name a token, pick *Read only* or *Read & write*, **Create**. The dialog shows
the token once, with the line to paste:

```bash
claude mcp add --transport http frac https://my.usefrac.app/api/mcp \
  --header "Authorization: Bearer rbk_…"
```

**Tokens** (`ApiToken`, `lib/apiTokens.ts`), checked by `pnpm run verify:mcp`:

- **One member, one company.** A token is made by a member for the company on screen
  and reaches that company's books only — through the same `workspaceDb` and the same
  row-level security as a browser session, so another workspace's ids resolve to
  nothing.
- **It acts as that member, never more.** Membership and role are re-read on every
  request, exactly as `requireWorkspace()` does for a cookie: remove someone from the
  team (or disable them) and their tokens stop on the next call — and are deleted, so a
  later re-invite doesn't revive them. *Read only* caps it further: such a token is
  never even shown a tool that changes the books. `close_books` / `reopen_books` are
  shown to owners and accountants only.
- **Only a hash is stored.** The secret is 32 random bytes, prefixed `rbk_`; the table
  holds its SHA-256 and last four characters. The nightly dump can't be replayed
  against the endpoint, and a lost token can only be revoked (the row deleted), not
  looked up. An owner sees and can revoke every token in the company; a member, their
  own.
- **The same token opens [the REST API](api.md)**, at the same access, for a program rather than an assistant.
- **Optional expiry**, 30 days to a year. "Last used" is stamped at most once a minute.

**The tools** (`lib/mcp/readTools.ts`, `lib/mcp/writeTools.ts`, `lib/mcp/loanTools.ts`,
`lib/mcp/assetTools.ts`, `lib/mcp/mileageTools.ts`, `lib/mcp/recurringTools.ts`,
`lib/mcp/homeOfficeTools.ts`). Accounts are named by
code (`5000`), amounts are US dollars, dates `YYYY-MM-DD`:

| | |
|---|---|
| Look | `get_company_overview` · `list_accounts` · `list_transactions` (by amount, missing files, to review…) · `list_journal_entries` · `get_account_ledger` · `list_category_rules` · `list_labels` (classes, locations, tags) · `find_transfer_matches` · `get_profile` (who this connection is, for ChatGPT's account labels) |
| Reports | `get_profit_and_loss` · `get_balance_sheet` · `get_cash_flow` · `get_trial_balance` · `get_runway` · `get_payments_by_payee` · `get_1099_contractors` · `get_year_end` · `get_tax_report` · `get_budget` (against actual) · `get_close_checklist` · `get_reconciliation` (statements: what is unreconciled, what changed since) · `list_activity` |
| Billing | `list_invoices` (what each customer owes, by age) · `list_bills` (what the company owes) · `list_items` (what is in stock, and what it cost) |
| Categorise | `categorize_transaction` (teaches a rule, like the UI) · `categorize_transactions` (several, one account) · `create_category_rule` (before the first charge) · `reclassify_transaction` (closed period) · `split_transaction` · `forget_category_rule` · `label_transactions` · `create_label` · `update_label` |
| Transfers | `match_transfer` · `unmatch_transfer` |
| Write | `add_transaction` · `create_journal_entry` · `reverse_journal_entry` · `delete_journal_entry` · `update_entry_memo` · `set_budget` |
| Chart | `create_account` · `update_account` · `remove_account` · `restore_account` |
| Loans | `list_loans` (with one's payments and schedule) · `add_loan` · `split_loan_payment` (principal and interest, by the terms or the lender's figure) |
| Assets | `list_assets` · `add_asset` · `book_depreciation` · `dispose_asset` |
| Mileage | `list_mileage` · `add_trips` · `book_mileage` |
| Recurring | `list_recurring` (how often, and what is due) · `book_recurring` (book or skip one that is due) |
| Home office | `get_home_office` · `set_home_office` |
| Feeds | `sync_banks` · `import_bank_statement` (a CSV, OFX, QFX or QBO file for a bank without a feed) · `reconcile_statement` (tick off a bank or card statement) · `set_opening_balance` (match a bank account to a statement) · `book_fx_residual` |
| Paperwork | `attach_document` (small files) · `get_upload_link` (a 30-minute link for the person to attach one) · `get_document` (reads a PDF or image back; images over ~4.5 MB described, not sent) · `remove_document` |
| Notes | `list_transaction_notes` · `add_transaction_note` · `delete_transaction_note` (its author's, or an owner's to delete) |
| Owners and accountants | `close_books` · `reopen_books` |

**Not tools, on purpose:** bank credentials, the team, renaming or creating a company.
Those stay with a person in the app; a token can't grant itself anything.

How it is built, for whoever adds a tool:

- **A tool holds no bookkeeping rule.** Each calls the `lib/` function the matching
  server action calls (`recategorizeLine`, `pairTransfer`, `createManualEntry`,
  `profitAndLoss`, …), so the refusals are the app's — a closed period, a pending card
  charge, a reversed entry, the bank side of an entry — and an assistant's figures are
  the screen's. If a rule lives in a server action or a page, move it to `lib/` first.
- **`lib/mcp/shared.ts`** is the edge: dollars ↔ cents, dates, accounts by code, and
  `registrar`, which decides from `kind` (`read` / `write` / `close`) whether this
  caller is shown the tool at all. A tool returns a plain object or throws `Refused`
  with a sentence the assistant can act on.
- **Stateless.** `lib/mcp/http.ts` authenticates every POST, builds a server for that
  caller, answers with one JSON body and forgets — no sessions, no SSE stream held
  open through the load balancer, nothing a deploy can drop. The route (`app/api/mcp/route.ts`) is
  public to the cookie middleware, like `/api/cron/*`, because its auth is the bearer
  token.
- **Limits.** One token gets 120 tool calls a minute (`TOOL_CALLS_PER_MINUTE`), counted
  per call in `registrar`, so a JSON-RPC batch is no way round it; past that each call
  comes back as an error saying to wait. A batch of more than 4 messages is refused whole
  with 400 (`MAX_BATCH`): the transport would run a hundred at once on a database pool
  every company shares. A request body can be 16 MB, for `attach_document`. Unknown
  tokens are limited by address, as the [REST API](api.md#errors)'s are.
- **What is refused before a tool runs** is what the REST API refuses, from the same code
  (`lib/api/input.ts`): text Postgres can't store (a NUL, half a surrogate pair), and a
  journal entry or a split of more than 500 lines.
- **A write made of several steps** that each commit by themselves
  (`reconcile_statement`) throws `PartlyDone` when a later step fails: the assistant is
  told what stands before what didn't, Activity records it and the pages refresh. A read
  that only decorates a write's answer (`book_recurring`, `set_home_office`) is left out
  of the answer when it fails, never reported as the write failing.
- A tool that changed the books calls `revalidateBooks()`, so a person with the app
  open sees what their assistant did on their next navigation.

`pnpm run verify:mcp` drives all of it with a real MCP client (the SDK's) against two
throwaway workspaces — tokens, isolation, every write tool and its refusals, and the
reports' figures against `lib/reports.ts`. Run it after touching `lib/mcp/`,
`lib/apiTokens.ts` or a `lib/` function a tool calls. Like `verify:ledger` it needs a
database of its own; CI's `db-check` gives it one (`scripts/ciDbCheck.sh`).

The ledger has no per-entry author, for people or assistants. The **activity log**
does: each change an assistant makes is an `ActivityEvent` with `via` "assistant",
the person whose token it used, and `client` — the token's or the OAuth app's name
(Settings → Activity).

## OAuth

`lib/oauth.ts` is a small OAuth 2.1 authorization server for the one resource,
`/api/mcp`, built the way the [MCP authorization spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
asks. Not Better Auth's OAuth plugin: what an app is granted has to be one member in
**one company** at a chosen access level, which is exactly an `ApiToken` row. So an
OAuth connection *is* an `ApiToken` — checked on every request by the same
`authenticateApiToken`, listed on the MCP page as a "Connected app", revoked
there like a token, and ended by removing the member.

| | |
|---|---|
| `GET /.well-known/oauth-protected-resource[/api/mcp]` | RFC 9728 — the resource and its issuer. The MCP 401 names it in `WWW-Authenticate: Bearer resource_metadata="…"` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 — the endpoints below. Both `.well-known` paths are rewrites (`next.config.ts`) onto `app/api/oauth/` |
| `POST /api/oauth/register` | RFC 7591 Dynamic Client Registration — open, as MCP clients expect, and grants nothing |
| `GET /oauth/authorize` | The consent page — a session, a company, an access level, Allow or Deny |
| `POST /api/oauth/token` | `authorization_code` (with PKCE) and `refresh_token` |
| `POST /api/oauth/revoke` | RFC 7009 — either token of the pair disconnects the app, as does a refresh token since rotated away |

The rules, checked by `pnpm run verify:oauth` (the SDK's own client, end to end):

- **PKCE S256 is required**; `plain` and no PKCE are refused. An app that asked for a
  client secret at registration must present it (Basic or form); otherwise PKCE alone
  carries it.
- **Redirect URIs match exactly** as registered — https anywhere, plain http only to
  localhost (on any port, RFC 8252), and a desktop app's own scheme (`cursor://`); never
  `javascript:`, `data:` or `file:`. **The page never redirects on an error by
  itself**: registration is open, so a "registered" URI is whatever a stranger chose,
  and an automatic redirect made this domain a hop to theirs. It says what's wrong and
  offers "Return to <host>" as a link.
- **Read only until the person chooses more.** Every SDK client asks for `read write`;
  the consent page starts at Read only whatever was asked, and shows where the access
  goes as its first fact, flagged unless it is an address Claude, ChatGPT or Cursor use.
- **Codes** live ten minutes and work once; a code presented twice also revokes the
  connection it bought. **Access tokens** live an hour; **refresh tokens** rotate on
  every use and lapse after 60 days unused. All three are stored as SHA-256 only. A
  refresh repeated within two minutes of rotating (parallel tool calls after the hourly
  expiry, a retry after a lost response) gets the same new pair — held in
  `ApiToken.lastRefresh`, encrypted and bound to its row, only under a data key, and
  cleared once the window has passed — instead of `invalid_grant`, which MCP clients
  answer with "sign in again". After that window an old token revokes the connection
  (reuse detection, RFC 9700 §4.14.2), however many rotations old: every refresh token
  of a connection carries the same secret, its family, whose hash is on the row
  (`refreshFamilyHash`), so a thief who has rotated twice is still caught when the app
  presents what it holds.
- **The consent page navigates itself.** Allow returns the redirect URL from a server
  action and the page does `location.assign` — a form POST that redirects off-site
  would break the CSP's `form-action 'self'` in Chrome, and the app may be a custom
  scheme. The page is outside the `(app)` group so someone with no company yet is told
  so rather than bounced to `/welcome`.
- Connecting the same app again replaces its earlier connection, and lapsed
  connections are cleared then, so the MCP page lists what is live. Registrations nobody
  ever connected with are dropped after 90 days, or oldest first once 20,000 are
  waiting; one that connected is kept, so the app can come back after being
  disconnected. A registration names at most 5 redirect URIs of 512 characters. At most
  20 registrations per client address (an IPv6 client's whole /64) and 1,000 in all per
  ten minutes. Bodies are capped at 32 KB as they stream, and an unexpected failure
  answers JSON `server_error`, never an HTML page.
- Not built: Client ID Metadata Documents (the newer alternative to registration); the
  apps in use all register.
