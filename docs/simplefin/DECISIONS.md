# SimpleFIN feed: decisions and what is still unmeasured

Non-normative. `spec.yaml` beside this file is the contract; this is why it says what it
says. Written 2026-12-19.

## Where the facts came from

The protocol page (`simplefin.org/protocol.html`, version "2.0.0-draft", changelog entry
"v2.0.0 - 2026-03-19") and the bridge's developer page
(`beta-bridge.simplefin.org/info/developers`), both fetched, not recalled. Then the demo
account: the developer page prints a fresh demo setup token on each load, which claims
like a real one. Everything marked `live` in the spec was measured on it with `curl`, and
`pnpm run verify:simplefin` with `SIMPLEFIN_SETUP_TOKEN` set runs a whole connect, link
and sync against it.

## What the live bridge does that the pages don't say

- **No `version=2`, no version 2.** The default answer is the old shape: `errors` as
  strings, an `org` object per account, no `connections`, no `conn_id`. `/info` lists
  only `["1.0"]` even though `version=2` works. We always send it.
- **No `start-date`, almost no rows.** The demo returned four rows per account, the last
  few days. A sync that relied on the default would look complete and hold three days.
- **Long ranges are accepted and quietly changed.** Over 90 days: HTTP 200, the range cut
  to the newest 90 days, and a `gen.api` entry saying it "was capped". Over 45 days (found
  by the first run of the live test, at 89): HTTP 200, all the rows, and a `gen.api`
  warning that this "may be capped" in future. So the window is 44 days, and `gen.api` is
  logged for us and never treated as the bank failing.
- **Ids are per account.** The demo's transaction ids are timestamps, the same in every
  account. The external id is the account's key and the row's id, both hashed.
- **Account ids have spaces** ("Demo Checking"). They only ever travel inside JSON here.
- **The claim is one use.** A second POST answered 403. The protocol page says its example
  demo token can be reused; the bridge's real demo tokens cannot.

## Why a person chooses where each account books

The protocol gives an account a name, a currency and a balance, and no type. A checking
account and a credit card look the same. Booking a card's rows onto an asset would put the
card's spend through the bank. So nothing is guessed: each account waits until an owner
links it to a bank account or says not to import it, and for now only bank accounts are
offered. Rows then book exactly like statement rows, onto the chosen account, which is why
a rebuild, the transfer matcher and the "added by hand, then imported" check need nothing
new: they already work from the bank line of a row whose source has no fixed account.

The link lives in a JSON column on `WorkspaceSettings`, not a table of its own. It is one
small map per company, read with the settings a sync already loads; a table would need its
own row-level security policy for no query that wants one. The account id in it is checked
under the workspace's scope when it is saved and again on every sync.

## Statements and the feed on one account

A bank gives the bridge about 90 days. A company moving in wants its earlier years too,
which come from statement files. The two must not book a day twice, and they name rows
differently, so the rule is by day: the feed skips rows dated on or before the account's
last statement row (as Mercury's feed does on 1070), and an import leaves out rows dated
from the feed's first booked day on. Not only through its last: a statement downloaded
today reaches past the feed's newest row, and booking those days would move the day the
feed starts from beyond rows the bank posts later, which neither would then book. Once the
feed is stopped (disconnected, or the account set not to import) an import takes the days
after its last. The feed's days are read from its rows, not the links, so they stay its own
whatever the links say now. Window starts are UTC midnights so the feed's first
day is a whole day as far as the bridge has it. A bank's own first available day may still
be partial; that is the bank's, and nothing here can see it.

The links stay when SimpleFIN is disconnected, so those days remain the feed's for a later
import, and a reconnect resumes onto the same accounts.

## The first pull

Newest window first, stopping after two windows in a row with nothing, twelve at most. One
quiet 44 days is common (a savings account); two in a row with every linked account silent
is taken as the end of the history. That makes a typical first pull five requests against
an allowance of about 24 a day "with a little leeway" during setup. The demo never runs
out of history, so the live test takes all twelve.

## Still unmeasured

- **The hour of `posted`.** The row's day is its UTC day. If a bank's `posted` were a true
  instant late in a US evening, its UTC day would be the next day. The demo's are
  synthetic. Check on a real connection before relying on day-exact matching with
  statements; the fix, if needed, is one line in `simplefinDateOf`.
- **Whether a pending row keeps its id when it posts.** Not stated. Pending rows are never
  asked for, so it only matters if the bridge sends them unasked.
- **The sign of a card's balance.** Not stated; moot until cards import.
- **What a disabled token answers.** Going over the allowance "beyond the warning level"
  disables the token; the status code is not stated. A 403 is handled; anything else shows
  as the bridge's own words.
