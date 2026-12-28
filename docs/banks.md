# Connected banks

Six providers, each connected per workspace from **Integrations** by an owner, with
credentials stored encrypted in that workspace's `WorkspaceSettings` row (not in
`.env`; [Secrets at rest](database.md#secrets-at-rest)). Every member can press Sync; the
12-hourly cron does it anyway. A sync pulls from the last successful one less an
overlap — 14 days for Brex and Wise, 45 for Meow and Ramp, 60 for Mercury, each
reasoned at its constant in `lib/syncWorkspace.ts` (`lastSyncAt` moves only when every
fetch succeeded, and no row failed for a reason that may pass) — the history on the first sync or after a 90-day gap — all of it
for Brex, Ramp and Mercury, ten years for Wise, the last year for Meow (match an older Meow account to a
statement, "Books against the bank" in [bookkeeping.md](bookkeeping.md#the-books-beyond-the-feeds)) — with a 30-second timeout and a short
retry on every provider call; one sync per company runs at a time (a lease in the
database). Saving a bank's credentials starts its first import at once, in the
background; a sync that outlasts 40 seconds carries on there while the page watches
(`components/SyncWatcher.tsx` asking `GET /api/sync/status`). Credentials that may
reach another account — another Brex token, Meow key or entity, Wise token or
profile, Ramp app or entity — reset that bank's cursor, so its next sync pulls the
history again (the `externalId` dedupe makes the overlap free); a Mercury token resets
it only while nothing from Mercury is booked, being checked against the same
organization after. A sync whose bank was disconnected or repointed while it ran
moves no cursor and writes back no reported balance.

| Provider | Client | Sync | Accounts |
|---|---|---|---|
| Brex | `lib/brex.ts` | `lib/sync.ts` | `1010` Brex Checking, `2000` Brex Card |
| Ramp | `lib/ramp.ts` | `lib/syncRamp.ts` | `2010` Ramp Card, `1095` Ramp Payments Clearing |
| Mercury | `lib/mercury.ts` | `lib/syncMercury.ts` | `1070` Mercury Checking, `2020` Mercury IO Card |
| Meow | `lib/meow.ts` | `lib/syncMeow.ts` | `1020` Meow Checking |
| Wise | `lib/wise.ts` | `lib/syncWise.ts` | `1030`–`1069`, one per currency |
| SimpleFIN | `lib/simplefin.ts` | `lib/syncSimplefin.ts` | Whichever bank accounts the company links |

## Wise is the multi-currency one

Brex and Meow are USD-only. Wise holds a separate balance per currency, so it
brought real multi-currency support with it:

- **Journal entries always balance in USD.** `JournalLine.debitCents` /
  `creditCents` are the USD reporting amount, so every existing report keeps
  working unchanged. A foreign line carries its own amount alongside in
  `nativeCurrency` / `nativeDebitCents` / `nativeCreditCents` / `fxRateToUsd`,
  all null when the line is natively USD.
- **One account per currency**, allocated from the `1030`–`1069` band the first
  time a currency is seen. `1030 Wise USD` is seeded; the rest appear on sync
  and are announced in the sync result.
- **`1090 Wise Transfers Clearing`** takes both legs of any balance-to-balance
  move. It should sit at zero — a non-zero balance means a leg hasn't synced, or
  is a realized FX difference to reclassify to `4950`. It **counts as cash**:
  between the two legs syncing, that money is genuinely in transit between two
  cash accounts, and excluding it would both hide it and make the cash-flow
  report file an ordinary transfer as an operating flow (a non-cash asset files
  by its band, `sectionFor` in `lib/reports.ts`: 10–14 operating, the rest
  investing).
- FX uses **Wise's own historical rate** at the transaction timestamp, frozen
  onto the `Transaction` row so a rebuild (`pnpm tsx scripts/rebuild.ts <slug>`) stays offline.

**`docs/wise.md` is the file to read before touching any of this.** It was
live-probed against a US-registered account on **2026-09-03** and records what is
confirmed, what is still docs-only, and the traps — chiefly that `totalFees`
duplicates a separate `FEE-` line and must never be booked, that fee lines carry
their *parent's* `details.type`, that statements over a personal token work
only for a business registered in the US, Canada, Australia, New Zealand,
Singapore or Malaysia, and that since ~2026-10-30
Wise answers a personal token's balance list with `[]`, so the sync finds each
balance through an undocumented by-currency statement instead and jars are not
synced ("Personal tokens can't list balances"). Because the sync moved its cursor
through those weeks while booking nothing, a Wise pull starts no later than the last
time the sync saw Wise's balances (`wiseCursor` in `lib/syncWorkspace.ts`, from the
`asOf` of the Wise ledgers' reported balances), whatever `wiseLastSyncAt` says.

The probe overturned two booking rules (both now fixed) and left the whole
multi-currency path — conversions, jars, any non-USD transaction — still
unverified, because none has ever happened on this account. `docs/wise.md` →
"Still unverified after the probe" is the list.

The remaining guards in `lib/syncWise.ts` turn a silent mis-booking into a loud
one and surface as errors in the Integrations sync result rather than quietly wrong
numbers. They are cheap and stay.

## Verifying the Wise booking rules

There is no test framework in this repo. `scripts/verifyWise.ts` is what stops
the booking rules drifting from the contract — pure checks, no DB, no token.
Several now encode the real statement shapes the 2026-09-03 probe returned:

```bash
pnpm run verify:wise
```

Run it after any change to `lib/syncWise.ts`, `lib/wise.ts` or `lib/currency.ts`.

## Ramp is a card paid from somewhere else

Ramp is card-only, and the bank that pays it is usually one Frac doesn't sync
(Mercury, for most YC companies). So unlike Brex — whose paydowns are booked from the
paying bank — Ramp books its own card in full from three of its feeds:

- **charges** — `/transactions?state=CLEARED`: a purchase is DR category / CR `2010`, a
  refund the reverse. Stored signed like a bank (purchase negative), not like the
  Brex card. Dated by Ramp's accounting date, taken as the company's calendar day like
  every feed's. Declines are left out.
- **payments** — `/transfers`, source `RAMP_PAYMENT`: DR `2010` / CR `1095 Ramp Payments
  Clearing`, described as from the bank Ramp names. They are transfer halves (charges are
  not), so once the paying bank is connected — or its statement imported — its
  outflow pairs with them after the sync and the clearing line goes: same amount, within
  a week (Ramp dates the ACH pull, the bank its posting), and only an outflow whose
  description names Ramp, so a same-amount wire to anyone else is never taken for one.
  Until then `1095` shows, negative, what was paid from a bank Frac doesn't see; it is
  not cash, and the payment reads as money out (the company paying its card). The close
  checklist lists a non-zero `1095` as a todo: a negative asset understates the total
  assets a CPA files from. While Ramp
  is connected a bank row can't be categorised to `2010` (that pays the card twice), a
  rule onto `2010` can't be taught, and one taught earlier is ignored — it is **Match
  transfer** against Ramp's payment, offered within a week. A payment Ramp later
  reports failed or returned comes back out (tombstoned, so the dedupe keeps it out); a
  matched or closed-period one is said in the sync result until a person reverses it.
- **cashback** — `/cashbacks`, statement credits: DR `2010` / CR `4100`.

Checked against Ramp's sandbox on 2026-10-14: settled charges less every payment less
cashback came to Ramp's own reported card balance to the cent. `pnpm run verify:ramp`
repeats that whole sync — connect check, tie-out, second sync, pairing, a returned
payment, a rebuild, one entity of several — when a sandbox credential is at hand
(`RAMP_SANDBOX` or `~/.ramp-sandbox`, `client_id:secret`) and the database is local; the
booking rules part needs neither, and runs in CI. So does a database half, which plays
the same sync — connect check, tie-out, pairing, a returned payment, the `2010` guard, a
rebuild — against a stand-in for Ramp's API in its documented shapes.

Connecting takes a Ramp developer app (Company → Developer, Client Credentials grant)
with `transactions:read`, `transfers:read`, `cashbacks:read`, `bank_accounts:read` and
`entities:read`. The client ID and secret are checked by calling every endpoint the sync
reads — Ramp issues a token for scopes the app doesn't hold, and only a call finds out —
and each sync mints a fresh token (they live ten days, with no refresh token). The
entity is always stored — a Ramp business with several is asked which one these books
are — and the rows are filtered to it again on our side, since Ramp ignores a query
parameter it doesn't know. Another app or entity resets the cursor. Frac books Ramp in
USD only.

`2010` and `1095` are seeded into every company (`since: 2`) but are not reserved codes:
a company not on Ramp may delete them. Before Ramp has booked anything, an account at
either code that isn't Ramp's — the wrong type, a bank, or a name without "Ramp" (a
"2010 Amex Card") — stops the connection and the sync with a sentence saying so
(`rampAccountsProblem`); entries already on the seeded Ramp Card (payments filed by
hand) are fine, and pair with Ramp's own. Once Ramp rows exist, the two can't be
re-coded or removed. `RAMP_API_BASE=https://demo-api.ramp.com` points a local server at the
sandbox; production never sets it, and api.ramp.com refuses sandbox credentials.

Not synced yet: pending charges (the sandbox has none to check their shape against),
reimbursements (paid from the company's bank, so they arrive with that bank's feed),
bills, and the card balance for **Books against the bank** (which covers bank accounts,
not cards). The vendor API's traps: a dead token is HTTP 404 `DEVELOPER_7002`, and so is
an id that doesn't exist.

## Mercury is the bank most of them have

Mercury is the bank most YC companies hold, and the one that usually pays their Ramp
card. Connecting takes a **Read Only** API token (Mercury → Settings → Tokens, created by
an admin). A Read and Write token needs a whitelisted IP, and Frac's tasks have none, so
only a Read Only one works — Frac sends nothing but GETs either way, and can't tell the
tiers apart. The token is checked against both endpoints the sync reads before it is
saved, and stored encrypted. Mercury deletes a token nobody uses for 45 days; the
twice-daily sync keeps it alive — while the company is in use: the cron skips one
nobody has signed in to and no assistant has called in 90 days (`DORMANT_DAYS` in
`app/api/cron/sync/route.ts`), so a company left that long comes back with its
Mercury token gone, to be made and pasted again.

- **Checking and savings** (`/accounts`, kinds `checking`/`savings`) all book to `1070
  Mercury Checking`, as Meow's do to 1020; a move between two of them pairs as a transfer
  by the Mercury account id. Mercury's reported balance for them, summed, is 1070's
  balance in **Books against the bank**.
- **Transactions** come from the org-wide `/transactions` with an explicit `start` (the
  per-account list quietly defaults to the last 30 days) and every status asked for by
  name: a first pull a year at a time from 2017, later ones what was created in the last
  60 days plus what posted since (a check cashed months on). Only `sent` rows book, dated
  when they posted; a pending one books once it posts (same id). The account filter is
  applied again on our side.
- **The kind decides** where it can: fees → 5900, interest → 4900, a sweep to Mercury
  Treasury → `1200 Treasury & Money Market` (straight there, not through the
  categoriser), card rows the purchase side whatever their sign. A row Mercury links as
  undoing another — an ACH return, a failed payment's refund, a merchant's refund — is
  the original undone, against the account the original went to (stored on the row, so a
  rebuild keeps it), never income. The rest go through the categoriser, with Mercury's
  merchant category as a hint below the vendor table (`lib/categorize/mercuryCategories.ts`).
- **Card rows** are any row with a card behind it (`cardId`) — Mercury sends a card
  refund as kind `other` — and so is a payment to or from the IO card's own account:
  both stay on the purchase side whatever their sign.
- **Checking ↔ savings** halves are paired by Mercury's own word — both kind
  `internalTransfer`, opposite amounts, two Mercury accounts, within a week — by
  `pairMercuryInternalTransfers` before the word-based matcher runs.
- **The IO card** (Mercury's own credit card) books onto `2020 Mercury IO Card`: each
  charge from the card's own account, dated when made, to its category; its autopay
  once, from checking, DR 2020 / CR 1070 (the card's mirror of it is skipped, as Brex's
  is). The card goes live once its whole history has booked (`mercuryCardSince`) — the
  first sync to see it pulls everything; until then — no IO card, or an account of the
  company's own at 2020 — an autopay is the spend, and at that moment those payments move
  onto the card (tried again after every sync while the card is live, so one that failed
  moves later). Its history doesn't book into the closed period: the autopays there stay
  the spend and can't move, so the card's rows dated there are left out, and the sync
  says how many and what they come to.
- **Not synced yet:** Treasury's own returns, and pending rows. A booked row Mercury later shows as reversed, or with another amount, with no
  linked return row, is said in the sync result rather than rewritten; so is a booked
  row Mercury no longer lists.

`1070` is seeded (`since: 3`) but not reserved, like Ramp's codes. Until Mercury is live
(connected, or its rows booked) it is a bank like any other — Mercury statements import
onto it, and when the feed connects it books from the day after the last one. A company's
own account at 1070, an opening balance or journal entry on it, or Mercury history on
another bank account (a statement import) stops the connection with a sentence saying so
(`mercuryAccountsProblem`); a token from another Mercury organization than the one
already booked is refused, at the paste and at every sync. Once Mercury has booked,
1070 keeps its code and "Mercury" in its name. `docs/mercury/` has the
contract (`spec.yaml`) and what is still unmeasured (`DECISIONS.md`).
Checked against Mercury's sandbox on 2026-10-18: every checking and savings account's
booked rows came to Mercury's own balance to the cent, the incremental sync booked nothing
new, and a rebuild changed nothing. `MERCURY_API_BASE=https://api-sandbox.mercury.com/api/v1`
points a local server at the sandbox; `pnpm run verify:mercury` repeats the whole thing when
`MERCURY_SANDBOX` (or `~/.mercury-sandbox`) holds a sandbox token and the database is local
(CI runs its offline and database halves).

## SimpleFIN is every other bank

[SimpleFIN Bridge](https://bridge.simplefin.org) reads a person's banks for them: they
sign up there (about $15 a year, paid to SimpleFIN; nothing to us and no developer
account of ours), link their banks, and make a **setup token**. Pasted into
Integrations, it is claimed once for an access URL, which is the whole credential and is
stored encrypted. The contract is [`simplefin/spec.yaml`](simplefin/spec.yaml), measured
against the live bridge; [`simplefin/DECISIONS.md`](simplefin/DECISIONS.md) says why.

- **Someone chooses where each account books.** One connection lists every account the
  person linked, and the protocol doesn't say which is a checking account and which a
  card. So nothing imports until an owner picks, for each one, a bank account of the
  company's (or "A new bank account", or "Don't import") under **SimpleFIN accounts** on
  Integrations. Bank accounts only for now, in US dollars. An account with rows in the
  books can't be pointed at a different ledger account.
- **Rows book like statement rows** (`source: "SIMPLEFIN"`): onto the linked account,
  categorised by the rules and the vendor table, paired with transfers, replayed by a
  rebuild. Pending rows are never asked for.
- **History.** A bank gives the bridge about 90 days. The first pull walks back in
  44-day windows until two in a row are empty (twelve at most); later syncs are one
  request reaching ten days behind the last. The bridge allows about 24 requests a day
  and disables a connection that goes well past it, so a sync within an hour of the last
  one, clean or not, asks it nothing and says so.
- **Older years come from statement files** imported onto the same account. The feed
  skips rows dated on or before the last statement row, and an import leaves out rows
  dated from the feed's first booked day on (only through its last once the feed is
  stopped), so no day is booked twice.
- **Errors.** A bank that needs signing in again at the bridge says so on the
  connection's row. Its accounts are marked as owed from where the sync stood
  (`owedFrom` on the link, as is an account whose ledger account was archived), so the
  other banks' cursor moves on at one request a sync, and the owed stretch is walked
  when the bank answers again. A revoked connection reads as refused credentials; an
  unpaid SimpleFIN subscription says so.
- **Verify** with `pnpm run verify:simplefin`: the client with fetch stubbed, linking and
  syncing on a local database, and, with `SIMPLEFIN_SETUP_TOKEN` set to the demo token
  from the bridge's developer page, a whole connect and sync against the bridge.

## Transfers between two of our own banks

A transfer is an outflow in one feed and an inflow in another; unmatched, it
inflates both expense and revenue. Exact same-currency pairs that say "transfer" (or
the company's name), both still Uncategorized, are matched after every sync — a row
already booked (a founder repaid on 2600, the card paid on 2000, a SAFE on 3200) is
never taken for half of one on its words; the rest are matched by hand from
the transactions list, which offers candidates within 25 % of the amount in the
opposite direction on another bank. The two legs rarely agree to the cent, and the
difference is booked to `4950 Realized FX Gain / (Loss)` (across currencies) or
`5900 Bank & Card Fees` (within one), never silently absorbed; a pair further apart
than 25 %, or a same-currency pair that would *gain* value, is refused as a mis-pick.
Each half's bank is read from the transaction's `source` (Brex checking, Meow, the
card, the Wise currency account), never from "the first asset line". **Unmatch
transfer** puts both halves back, and the pair is remembered (`TransferRejection`) so
the matching after the next sync doesn't join them again; matching the two by hand
still works. A card charge is never one half of a transfer: the
card's paydown is booked from the bank that paid it — or, for Ramp, from Ramp's side as
a `RAMP_PAYMENT`, which the paying bank's outflow pairs with. Two accounts at the same bank —
two Brex cash accounts, Meow checking and savings — book to one ledger account; a move
between them pairs too, told apart by `Transaction.providerAccountId` (the bank's own
account id). Money swept into T-bills or a treasury account goes to `1200 Treasury &
Money Market`, a cash equivalent: categorise one sweep there and the rule takes the
rest, so it is neither burn nor income.

Meow and Wise book an outflow as a card paydown only when the description names the
Brex *card* (`paysBrexCard` in `lib/feedSigns.ts`); "Brex" alone is a top-up of Brex
Checking and is left for the matcher. Brex Checking also trusts its own
`BREX_CARD_PAYMENT` type. A paydown worded otherwise is taught once: categorise it to
`2000 Brex Card` and the rule takes the rest. A card paid from a bank Frac doesn't sync
never shows a paydown at all, so the Overview (and `get_company_overview`) warns when
the card owes money and none has been booked for 45 days. Card refunds — Brex
`REFUND`/`CHARGEBACK`, a Wise `CARD` credit — reverse the purchase's category rather
than counting as income.

A rebuild — `pnpm tsx scripts/rebuild.ts <slug>` (it names the database it is pointed
at, and wants `--yes` after the slug anywhere but a local one), an operator tool, not a
button — replays the bank feeds only, leaves the closed period and any reversed
feed entry alone (its reversal mirrors the lines as they were), and exits
non-zero if any row could not be re-booked. It **resets transfer pairings between
feed transactions** along with what a person did to a feed entry itself — a
re-categorisation nobody taught as a rule, a split, a memo edited by hand, the
category a merged hand-added duplicate brought: `rebuildJournalEntries` clears
`transferPairId`, so both halves of a matched transfer come back as ordinary
transactions, and the script's own post-sync pass (`finishSync`) re-pairs the
obvious ones before it exits. Leaving the pairing in place would either resurrect
the hidden mirror with a fresh entry and double-count the transfer, or strand
the primary half with no entry at all. Anything typed in by a person —
manual journal entries, transactions added by hand, reversals, a deleted feed
entry, and any transfer paired with a hand-added transaction — is left untouched.
