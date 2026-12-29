# Wise Business — integration decisions

Grounding date: **2026-08-26** (docs). **Live-probed 2026-09-03** against a
US-registered business profile with a personal API token. The statement rows are
checked with zod at the client boundary (`lib/wise.ts`) since 2026-09-30, so a
shape change is a reported row rather than a mis-booked one.

Docs claims come from `https://docs.wise.com/<path>.md` — every docs page has a
markdown twin; the HTML site is a client-rendered SPA and scrapes empty.

`verified: live` = observed in a real API response on 2026-09-03.
`verified: docs` = read in Wise's reference, still unconfirmed live.
`verified: no` = our design intent.

**The live probe changed the code.** Two booking rules were wrong and are now
fixed; see "What the live probe overturned" below. The account at probe time
held 3 balances (USD, and EUR and GBP at zero) and 9 USD transactions over a
few months, so anything needing a conversion, a jar, or a non-USD statement is
still `verified: docs` only — this is a young account and the probe could not
exercise those paths.

## The contract we built against

| Thing | Value | verified |
| -- | -- | -- |
| Base URL | `https://api.wise.com/2026Q3` | **live** |
| Versioning | Global CalVer in the URL path. Quarterly. `2026Q4` becomes Latest on **1 Oct 2026** | docs |
| Auth | `Authorization: Bearer <personal API token>` | **live** |
| Profiles | `GET /profiles` | **live** |
| Balances | ~~`GET /profiles/{profileId}/balances?types=STANDARD,SAVINGS`~~ — `[]` to personal tokens since ~2026-10-30, see below | **live** |
| Multi-currency account | `GET /profiles/{profileId}/multi-currency-account` → `{ id }`, 404 when none | **live** 2026-12-14 |
| Balance currencies | `GET /borderless-accounts-configuration/profiles/{profileId}/available-currencies` → `["AED", …]` (51) | **live** 2026-12-14 |
| Balance by currency | `GET /v3/profiles/{profileId}/borderless-accounts/{accountId}/statement.json?currency=…` → `request.balanceId`; 422 `request.invalid.balance_id` when none | **live** 2026-12-14, **undocumented** |
| Statement | `GET /profiles/{profileId}/balance-statements/{balanceId}/statement.json` | **live** |
| Statement params | `currency` (required), `intervalStart` (required), `intervalEnd` (required), `type`, `statementLocale` | **live** |
| Historical FX | `GET /rates?source=<cur>&target=USD&time=<ISO ts>` | **live**, back to at least 2020 |

`/2026Q3`, `/2026Q4` and `/v2` all answered 200 and returned the same shape;
`/v1` answered too but with a different one (see the profile-casing note below).
Note that **Wise auth-gates before routing**: a deliberately nonsense path
returns the same `401` as a real one, so a 401 says nothing about whether the
path exists. Only a valid token can tell you that.

### Two documented constraints, one of which did not reproduce

1. **"Statement interval cannot exceed 469 days" — NOT reproduced.**
   `verified: no`. Intervals of 470, 800, 1200, 2000 and 3650 days were all
   accepted. The windowing in `lib/wise.ts` is therefore belt-and-braces rather
   than load-bearing — **keep it**: the probe account was a few months old, so
   no window tested actually contained more than 5 months of data, and a cap
   that only bites on a long history would not have shown up here.
2. **The statement endpoint has no pagination at all.** `verified: docs`, and
   consistent with what we saw (no cursor field in a 9-transaction response).
   Untested against a response large enough to need one.

## Decisions

### Personal API token, and why it only works in six countries

Wise's personal-token docs state plainly:

> Funding transfers and retrieving balance statements via API are not supported
> except for accounts based in the US, Canada, Australia, New Zealand,
> Singapore, and Malaysia.

So the statement endpoint — the entire basis of this integration — is
available on a personal token only to a business registered in one of those
six countries. **A UK or EEA business can't sync Wise this way**; that would
need a Wise Platform partnership (OAuth 2.0 + mTLS).

Related: the statement endpoint is **SCA-protected where SCA applies**. Wise:
"If your profile is registered within the UK and/or EEA, SCA most likely
applies to you." A profile registered in the six countries most likely isn't. If a sync ever
starts returning **`403`**, that is the SCA signal, not a bad token — the fix is
a one-time-token flow (`/guides/developer/auth-and-security/one-time-token`),
not re-pasting the key. `lib/wise.ts` special-cases 403 with that message so
the Integrations error tells you which of the two it is — unless the body says
`not-allowed.action`, which is Wise refusing a personal token that call
outright (as it does the single-balance endpoint, below): no step of the
customer's fixes that, and the message says so instead of blaming SCA.

### Personal tokens can't list balances (since ~2026-10-30)

Wise's personal-token page now lists what a personal token may call — quotes,
recipients, transfers, batch groups, transfer tracking, and balance statements
for accounts in the six countries above — and balances are not on it. The list
endpoint doesn't refuse, it answers **`200 []`**, which is why the sync said
"Wise shows no balances on this profile" for six weeks while the account held
money and took a card charge. Probed live on 2026-12-14 with a personal
token, every result matched that list:

| Call | Result |
| -- | -- |
| balance list, on `2026Q3`, `2026Q4`, `v4`, and `v1/borderless-accounts` | `200 []` (the account itself is still listed) |
| one balance, `GET /v4/profiles/{p}/balances/{id}` | `403 not-allowed.action` |
| cards, bank account details | `403` |
| recipients, transfers | `200` |
| statement by balance ID | `200`, rows up to date |

The last sync that saw balances was 2026-10-30 (the `asOf` in
`reportedBalances`); Wise's changelog says nothing. A new token changes
nothing. OAuth tokens keep full access, but they are for Wise Platform partners
only (a partnership agreement, not a setting).

So `wise.findBalances` finds them another way: the multi-currency account's ID,
the ~50 currencies it can hold, and for each currency a one-day statement by
account and currency, which names the balance it read (`request.balanceId`) and
closes on its amount — or answers 422 when no balance holds that currency.
A balance closed since the last sync reads the same as one never opened, so
when the books still hold money in a currency Wise shows no balance for, the
sync says so on the connection's row (its last rows can't be pulled any more)
and drops the balance Wise last reported for it.
About 2–3 s for 51 currencies at six at a time. The statement pull is then the
documented by-balance call as before, under the same IDs, so `externalId`s
(`wise_<balanceId>_<ref>`) did not change — checked against a production
ledger on 2026-12-14: every Wise row it held was under the one balance ID
`findBalances` found, with no reference booked twice. A replay of a live
account into an empty database the same day booked every row with `1030` on
Wise's own closing balance, and a second sync booked nothing.

What this costs:

- **The by-currency statement is undocumented.** Wise can withdraw it like the
  list. If balances go missing again, check it first; the fallback is OAuth.
- **Jars (`SAVINGS`) can't be found**, so they are not synced. A move into a jar
  shows on the balance's statement as a cross-balance line and waits in `1090`
  clearing, so the books still hold the money, just not under `1030`. A
  workspace that moved money into a jar *before* this, when both legs booked to
  the currency's account, will see that account over Wise's reported figure
  by what the jar holds: the report is now the standard balance alone.
- The sync of 2026-10-30 → 2026-12-14 advanced the cursor while booking
  nothing. A pull now starts no later than the last time balances were seen
  (`wiseCursor` in `lib/syncWorkspace.ts`, from the Wise ledgers' reported
  `asOf`), so the first sync after the fix reaches back past 2026-10-30, and a
  cursor that ever moves without balances being seen is not trusted again.

## What the live probe overturned

Two booking rules were wrong. Both were found by replaying the real statement
and both are fixed.

### 1. `totalFees` is informational — the guard was refusing valid transactions

`verified: live`. On a `type=FLAT` statement a transfer's fee arrives **twice**:
once as `totalFees` on the parent line, and once as **its own transaction**,
keyed `FEE-<parent reference>` with the description
`"Wise Charges for: <parent reference>"`.

The ground truth is the running balance. Summing `amount.value` over all 9 lines
walks `startOfStatementBalance` → `endOfStatementBalance` exactly.
So `amount.value` alone is complete: **`totalFees` must never be booked.**
Every sync checks the same walk on each statement it pulls (`statementGap` in
`lib/syncWise.ts`) and reports a window whose rows don't add up to its balance's
move: a row Wise left out, or one read wrong. It doesn't hold the cursor — the
same window would read the same way again.

```
TRANSFER-1000000001       -1200.00   totalFees 6.10   running 800.00
FEE-TRANSFER-1000000001      -6.10   totalFees 0      running 2000.00
```

The old guard treated non-zero `totalFees` as a fatal error. That was the right
instinct — booking both really would double-count — but the wrong action: it
**refused to book 2 of the 9 real transactions**. `totalFees` is now simply not
read, and the code says why so nobody re-adds it.

### 2. Fee lines carry the PARENT's `details.type`, so `FEE_TYPES` could not see them

`verified: live`. The fee on a `TRANSFER` is itself typed `TRANSFER`; the fee on
a `MONEY_ADDED` is typed `MONEY_ADDED`. Neither is in `FEE_TYPES`, which matches
on `details.type` — so both fee lines fell through to the keyword categorizer.

Worse, the categorization was **exactly inverted**. The vendor table matches a
bare `fee` to `5900 Bank & Card Fees`, and Wise appends `"(fee: 6.10 USD)"`
to the *parent's* description:

| line | old | new |
| -- | -- | -- |
| `Sent money to Lantern Events Limited (fee: 6.10 USD)` — $1,200.00 vendor payment | **5900 Bank & Card Fees** ✗ | 6900 Uncategorized ✓ |
| `Wise Charges for: TRANSFER-1000000001` — the actual $6.10 fee | **6900 Uncategorized** ✗ | 5900 Bank & Card Fees ✓ |

Fixed by `isFeeLine()` (matches the `FEE-` reference prefix, the only reliable
signal) and `stripFeeSuffix()` in `lib/categorize/normalize.ts` (strips the
`(fee: …)` parenthetical inside `searchText`, so the vendor table, the rule
learner and the post-sync pass all see the same text, while the entry memo
keeps the full text).

The fee on a `CONVERSION` is typed `CONVERSION`, and the cross-balance branch
used to see it first: every conversion fee booked against `1090` clearing, which
counts as cash, instead of `5900`. `wiseLinesFor` now handles a `FEE-` line before
anything else (2026-10-13, sweep S10); a credited fee line is the fee refunded.

### `referenceNumber` — unique in practice, guard retained

Wise describes it as "Wise assigned unique transaction reference number. **Can
be used to map refunds to the original transfer.**" Those two sentences are in
tension: if a refund carries its original's reference, the field is not unique.

`verified: live`: all 9 references were unique, and the fee lines take a derived
`FEE-<parent>` rather than reusing the parent's. But **no refund appeared in the
probe window**, which is the case the warning is actually about — so the
duplicate scan stays. It reports repeats instead of letting `externalId` dedupe
drop them silently.

### Multi-currency: entries balance in USD, ledgers read in native

This is the part that is not just "a third bank".

A journal entry **cannot** balance across currencies — a €100 debit does not
offset a $100 credit. So:

- `JournalLine.debitCents` / `creditCents` remain the **USD reporting amount**,
  always. Every existing report (`lib/balances.ts`, trial balance, balance
  sheet, P&L, cash flow) keeps summing exactly what it summed before and needed
  no changes.
- The native amount rides alongside in `nativeCurrency` / `nativeDebitCents` /
  `nativeCreditCents` / `fxRateToUsd`, **all nullable**. `null` means "native is
  USD and equals the reporting amount". Existing rows are correct as-is with no
  backfill.

Conversion uses Wise's own historical rate at the transaction timestamp
(`GET /rates?...&time=`), not a third-party FX feed — same vendor, same token,
and the rate that actually applied. The resolved rate is persisted on
`Transaction.fxRateToUsd` so that a rebuild (`pnpm tsx scripts/rebuild.ts`,
an operator tool) **stays offline**: re-fetching rates would silently re-value
history at today's rate.

### One account per currency, allocated on demand

`1030` **Wise USD** is seeded. Every other currency gets the lowest free code in
the **`1030`–`1069`** band the first time it is seen, named `Wise <CUR>`, with
`Account.currency` set. Allocation is inside a transaction and retries once on a
unique-code collision, so two concurrent syncs cannot both claim `1031`.

Accounts are matched **by currency, not by Wise `balanceId`**. If Wise ever
closes and reopens a EUR balance, it is still the same "our EUR money" ledger.
It also meant SAVINGS jars folded into their currency's account; since the
balance list went (above) jars aren't synced at all.

### Direction comes from `type`, never from the sign alone

`verified: live`: `amount.value` **is** signed — every `DEBIT` was negative and
every `CREDIT` positive across all 9 transactions. The docs were right and
`directionConflict` never fires on real data.

The guard stays anyway, because the failure it prevents is silent and total. If
Wise ever reported absolute values the way Meow does, a direction test of the
form `type === "CREDIT" || value > 0` would evaluate true for *every* outflow and
book an entire statement as income — the bank balance grows instead of shrinking,
and nothing complains.

So `isInflow()` trusts `type` alone and falls back to the sign only when `type`
is absent, and `directionConflict()` treats a disagreement between the two as an
error. Two independent signals that should always agree, and we stop when they
don't.

### Wise's JSON is checked at the boundary

`lib/wise.ts` runs every statement row through a zod schema (reference,
type, date, signed numeric amount); a row that fails is reported in the sync's
errors with its reference and not booked. The `num()` coercions in
`lib/syncWise.ts` remain underneath as belt-and-braces.

`verified: live`: monetary values arrive as **JSON numbers**, not strings
(`"value": -1200.0`, and `0` vs `0.0` varies between fields on the same line).
The `num()` coercions are therefore belt-and-braces rather than load-bearing.
They stay, since nothing enforces that and the cost is one function call.

### Cross-balance moves go through a clearing account

A conversion or a jar move produces **two independent statement lines in two
different statements**, and neither line tells you what the other side was. The
outgoing leg in the USD statement does not say whether the money went to a EUR
balance or a USD jar.

So each leg books against **`1090 Wise Transfers Clearing`**:

- outgoing leg: DR `1090` / CR `Wise <cur>`
- incoming leg: DR `Wise <cur>` / CR `1090`

When both legs have synced, clearing nets to zero. Two useful properties fall
out of this for free:

1. A **non-zero clearing balance is a live reconciliation signal** — either a
   leg hasn't synced yet, or something is genuinely unmatched.
2. On a cross-currency conversion the residual left in clearing **is** the
   realized FX gain/loss, because the two legs were converted to USD at
   different rates. Reclassifying that residual to `4950 Realized FX Gain /
   (Loss)` is not automated — see Not built.

`1090` **counts as cash** (`FEED_CASH_CODES`, `lib/accounts.ts`), which looks wrong
for a suspense account. It isn't: between the two legs syncing, the full leg amount
sits in clearing and that is real money in transit between two cash accounts.
Excluding it would drop that money out of cash on hand, and — because the
cash-flow report files a non-cash asset's movement as a flow (`1090`, a current
asset, under operating; `sectionFor` in `lib/reports.ts`) — would report an
ordinary transfer between two Wise balances as cash spent and received.

### An unrecognized `details.type` is reported, not guessed at

The documented enum has 16 members and `KNOWN_DETAIL_TYPES` lists all of them.
Anything outside it falls through to a review bucket (`6900 Uncategorized
Expense` or `4990 Uncategorized Income` — never revenue, and not `4900 Other
Income` either) and is reported once per sync.

This matters most for **SAVINGS jars**. Jars aren't synced since the balance
list went ("Personal tokens can't list balances"), so a jar move arrives as one
line on the standard balance's statement. Recognized as cross-balance, it waits
in `1090` clearing, which is right: the money is still the company's. If it
carries some type not in `CROSS_BALANCE_TYPES`, it books as expense or income
instead and this report is what catches it. The enum has no jar-specific
member, so cross-balance is the expectation.

### Currency minor units are not all 2

`toCents(x) = round(x * 100)` is wrong for JPY/KRW/VND/CLP/ISK (0 decimals) and
for BHD/JOD/KWD/OMR/TND (3). `lib/currency.ts` carries the exception table and
defaults to 2. This costs fifteen lines and removes a whole class of silent
100x errors — Wise will happily hand us a JPY balance.

## Where docs and reality disagree

**`GET /profiles` type enum.** Documented as `Enum: "PERSONAL"` with no
`BUSINESS` member. `verified: live`: the token returns **two** profiles, one
`PERSONAL` and one `BUSINESS`, so the enum is simply a docs bug. `lib/wise.ts`
does not validate against it.

**Casing differs by API version.** `verified: live`, and this is why the
case-insensitive match matters:

```
/2026Q3/profiles → type: "PERSONAL" | "BUSINESS"   (upper)
/v1/profiles     → type: "personal" | "business"   (lower)
```

A strict `=== "BUSINESS"` would work on `2026Q3` and silently fail on `v1`,
falling through to "no BUSINESS profile found". `resolveProfileId` upper-cases
before comparing, so both work.

**The 469-day statement cap** did not reproduce at all — see the constraints
section above.

## Transfers between Wise and Brex/Meow

Moving money between two of our own banks is not one event to the books — it is
an outflow in one feed and an inflow in another, neither of which knows about
the other. Left alone it inflates expense and revenue by the transfer amount.

**Matching now works across currencies.** `matchTransfer` used to require
`Math.abs(primary.amountCents) === Math.abs(mirror.amountCents)`, which made a
Wise EUR → Brex USD move impossible to match — precisely the case where you most
need to. The two legs of a real transfer rarely agree to the cent: send €200 and
$217 arrives. That difference is real money, so it is **booked, not absorbed**:

- different currencies → `4950 Realized FX Gain / (Loss)`
- same currency → `5900 Bank & Card Fees` (a short arrival is a fee)

Value lost in transit debits the difference account; value gained credits it, and
the entry balances either way. A sanity bound still refuses a pair more than 25%
apart — that replaces exact-equality's job of catching a mis-pick, and no FX
spread plus fee comes near it.

**Same-currency pairs are detected automatically, cross-currency ones are
matched by hand.** `autoMatchTransfers` (`lib/transfers.ts`) is provider-
agnostic and runs after every sync: same amount, same currency, opposite sign,
different banks, within three days, and one side saying "transfer" or the
company's name. A Wise USD → Brex move that fits pairs itself. A EUR → USD move
never has the same amount on both sides, so it is one click on "Match transfer",
which offers candidates within 25 % and books the difference to 4950. Nothing
guesses at Wise description text: a wrong guess would book a transfer against
the wrong account on *both* feeds, which is a double-count — worse than a
visible pair one click from correct.

## Not built (deliberate)

- **Period-end revaluation.** A EUR balance's USD carrying value drifts with the
  rate. Recognising that unrealized gain/loss needs product decisions we have
  not made (which rate, which date, which account) and is a separate feature
  from connecting a bank.
- **Automatic FX gain/loss reclassification** out of `1090`. Needs leg-pair
  matching first. `4950` is seeded and ready.
- **Writes of any kind.** This integration issues `GET` only. Note the honest
  phrasing: we do not issue writes — the *token* is not read-only, because Wise
  personal tokens have no read-only scope to request.

## First live probe — results (2026-09-03)

| # | Question | Answer |
| -- | -- | -- |
| 1 | Does `/2026Q3/profiles` work, or does it need `/v1`? | **`2026Q3` works.** `2026Q4` and `v2` too; `v1` works but lower-cases the profile type |
| 2 | Is `totalFees` zero on every `type=FLAT` line? | **No — and the guard was wrong.** It duplicates a separate `FEE-` line; never book it. Fixed |
| 3 | Are `referenceNumber`s unique within a balance? | **Yes**, all 9 — but no refund was in the window, so the scan stays |
| 4 | Does a conversion emit both cross-balance legs, or `CONVERSION` on one side? | **Untested.** No conversion has ever happened on this account |
| 5 | Does `GET /rates` accept `time=` on a personal token, how far back? | **Yes**, verified to 2020-01. Returns an array |
| 6 | Which `details.type` values appear? | `DEPOSIT` ×4, `TRANSFER` ×2, `MONEY_ADDED` ×2, `UNKNOWN` ×1 — all already known |
| 7 | Numbers or strings on the wire? | **Numbers.** `num()` is belt-and-braces |
| 8 | Is `amount.value` really signed? | **Yes.** `directionConflict` never fires on real data |

### Replay result

Feeding the three real statements back through `syncWise` books **9 entries, 0
errors**, and `1030 Wise USD` nets to **Wise's own `endOfStatementBalance`,
to the cent**. Trial balance stays balanced. `1031 Wise
EUR` and `1032 Wise GBP` are allocated from the zero-balance EUR/GBP balances.

### Still unverified after the probe

This was a young account (a few months old, 3 balances, 9 transactions). None of
the following has ever occurred on it, so every multi-currency path remains
`verified: docs`:

- **A conversion**, hence the whole `1090` clearing mechanism, the two-leg
  netting, and the FX residual. Probe #4 above.
- **A SAVINGS jar** — the account has none, and since 2026-12 jars aren't
  synced at all (`wise.findBalances` can't see them).
- **Any non-USD transaction.** EUR and GBP balances exist but are empty and
  their statements are empty, so `toUsdCents`, the native-amount columns and
  `fxRateToUsd` have never run on real data.
- **A refund**, the case the duplicate-reference scan exists for.

The first EUR or GBP transaction is the next thing worth watching closely.
