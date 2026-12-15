# Mercury feed: decisions and what is still unmeasured

Non-normative. `spec.yaml` beside this file is the contract; this is why it says what it
says. Written 2026-10-18 from Mercury's own documentation, before any token existed.

## Where the facts came from

Mercury publishes no downloadable OpenAPI file (`openapi_download` is disabled on the
ReadMe project), but every reference page has a `.md` variant that embeds that operation's
OpenAPI 3.0 definition: `docs.mercury.com/reference/<slug>.md`. The full registry file
(`mwb-openapi.yaml`, id `4t4wegs0mvbkybcm`) is reachable through ReadMe's registry API and
matched the per-page definitions byte for byte for every transaction path. Prose came from
`docs.mercury.com/docs/getting-started.md`, `api-token-security-policies.md`, the Events
page and the changelog. Nothing in `spec.yaml` is from memory.

## The traps the docs show

- **The per-account list defaults to the last 30 days.** `GET /account/{id}/transactions`
  has `start` defaulting to 30 days ago. A first sync that relied on the default would book
  a month and look complete. We use the org-wide `GET /transactions` (default: the first
  transaction; filters on createdAt; cursor pages) and always send `start` anyway: a full
  pull walks a year at a time from 2017 (`MERCURY_HISTORY_FROM`, older than any Mercury
  account), so nothing rests on an account's `createdAt` or the zone of a date-only `start`.
- **The two lists page differently.** Per-account: offset plus `total`, default order
  desc. Org-wide: cursor (`start_after` = `page.nextPage`), default order asc, no total.
  Treasury: an integer `cursor`, default limit 100. A walker written for one breaks on the
  others, so each has its own and a repeat-cursor guard.
- **Amount is signed dollars, and the sign is documented only on the Events page.** The
  Transaction schema's `amount` has no description at all. `multipleOf: 0.01` says
  dollars. `merchant.amount` is the opposite: integer minor units of the merchant's
  currency.
- **Nothing documents what a kind means.** The 23 `TransactionKind` values are an enum with
  no per-value text. The booking rules key on kind only where the name is unambiguous
  (fees, interest, treasury transfers, card refunds, IO card); everything else goes
  through the categoriser by the sign.
- **IO and Treasury are separate products in the API.** `GET /credit` and `GET /treasury`
  list their accounts; Treasury has its own transactions endpoint and schema; IO has none
  documented. Whether `/accounts` also lists them is undocumented — hence booking only
  `kind` checking/savings and re-filtering rows by `accountId` on our side.
- **Status has no definitions.** The only flow statement (Send Money guide) is
  pending → sent on success, else cancelled/failed/reversed/blocked. The Events example
  shows one id moving pending → sent with `postedAt` filled in, which is why booking on
  `sent` with the id as the key is safe. Whether a `sent` row can later become `reversed`,
  or a return arrives as its own row linked through `relatedTransactions`
  (`ReturnToOriginalTransaction`), is not documented. Both are plausible; the two need
  opposite handling. Phase 1 reports a change rather than guessing (see below).
- **Timestamps.** Documented `yyyy-mm-ddThh:MM:ssZ`; examples carry microseconds; event
  payloads use `+00:00`. `new Date()` reads all three.
- **Tokens die after 45 unused days** and are downgraded after 45 days of unused write
  permission. The cron's 12-hourly sync keeps a token alive; a workspace the cron skips
  (nobody active for 90 days) will find its token deleted.
- **A Read and Write token needs a whitelisted IP.** Frac's Fargate tasks get a new public
  IP each start, so only a Read Only token (or a Custom one without asterisked scopes) can
  work. That is the token the hint asks for; Frac cannot verify a token's tier.

## Decisions

**One ledger account, 1070 Mercury Checking, for checking and savings.** As Brex cash and
Meow do: two accounts at one bank book to one ledger account and a move between them pairs
by `providerAccountId` (sweep S12). 1070 is the first code after Wise's 1030–1069 band.

**Seeded but not reserved; cash by flag, a fed bank by name.** The Ramp precedent
(2010/1095): a company may already hold its own 1070, and one not on Mercury may delete
the seeded one; reserving would freeze a company's own 1070 in place. This went round
twice. The first draft made 1070 cash by its `isCash` flag; building it showed that the
guards keeping a feed's other side off its own bank (the rule learner, re-categorising,
the bank flag) asked `isFeedCashCode`, so a flag-only 1070 let a rule book Mercury money
twice — and 1070 went into `FEED_CASH_CODES`. Review round 2 then showed what that cost: a
company's own 1070 (a prepaid expense, an SVB account) became cash on deploy and lost its
rules. Now the seeded row carries `isCash`, and the guards ask `isFeedBank(account)` —
the feeds' codes, plus 1070 when its name says Mercury. `mercuryAccountsProblem` refuses a
1070 that isn't a bank named Mercury, and once Mercury has booked, 1070 keeps its code,
its name and its bank flag.

**Statements on 1070 are a cutover; statements elsewhere are refused (phase 1).** The README
has long told founders to import a Mercury CSV onto a bank account of their own — and
1070, the first free asset code after Wise's band, is where many would have made it.
Until Mercury is live (connected, or its rows booked), 1070 is a bank like any other:
statements import onto it, rules may point at it. When the feed connects, it books from
the day after the last statement row, so 1070 holds one history: statements, then the
feed. (Code review found the earlier, name-only rule left such a company unable either to
import or to connect.) Statements on a Mercury-named account at another code would be
booked twice into 1070; there is no "undo import", so the connect check refuses and says
why. Adopting that account is open decision `prior_history`.

**Another organization's token is refused once rows exist.** Each token belongs to one
Mercury organization. A second company's token pasted over the first would book its
transactions into these books; the account ids it sees must overlap the ones already
booked.

**A booked row that changes is reported, not rewritten (phase 1).** If a sent row later
reads `reversed` and Mercury *also* posts the return as its own row, reversing ours would
double the correction; if it doesn't, keeping ours overstates spend. Until the probe shows
which, the sync says what changed and a person decides. Ramp's failed-payment removal is
the pattern to adopt once the shape is known.

**Pending rows aren't booked.** As Meow. Brex's provisional pending rows need prune logic,
and Mercury's pending card holds can settle at a different amount.

**IO card charges were skipped** — superseded by the IO card feed (2020, below). Until the
card is live the autopay from checking books as an ordinary outflow. `creditCardTransaction`
and `creditCardCredit` are still skipped if they ever arrive on a deposit account, so they
can never be counted beside the autopay that pays them.

**Kind → fallback codes** where the kind is unambiguous: every fee kind (including Mercury's
own subscription fee) → 5900, fee rebates credit 5900; `interestPayment` in → 4900;
`treasuryTransfer` → 1200 (a cash equivalent, so a sweep is neither burn nor income — the
docs/banks.md's rule for treasury sweeps, applied by the bank's own word instead of a taught rule).
A card refund (`debitCardCredit`) credits the purchase's category, as Brex and Wise refunds
do, never income.

**Mercury's merchant category is a hint below the vendor table**, like Ramp's spend
category: Mercury's categories come from the card network and are coarser than our chart
("Software" can't tell SaaS from cloud). Unmapped categories are left alone.

**Descriptions lead with the counterparty name** so a learned rule keys on the
counterparty ("vercel inc"), not on bank boilerplate. Nothing is added to them: checking ↔
savings halves are paired by `pairMercuryInternalTransfers` on Mercury's own kind (the
first draft appended "Transfer" for the word matcher; round 1 showed why not).

## What review round 1 overturned (2026-10-18)

Five lenses, each finding put to a skeptic: 28 confirmed of 34. The ones that changed code:

- **The Treasury sweep never reached 1200.** The draft passed `'1200'` as the
  categoriser's fallback, but `buildCategorizer` maps only category accounts and the
  reserved codes, so the fallback resolved to Uncategorized. The offline check passed
  only because its hand-built map included 1200. Sweeps now book to `ctx.treasury`
  directly, and the check builds its map the way the app does.
- **Returns would have booked as income.** Mercury's `relatedTransactions` (required on
  every row) links an ACH return, a failed payment's refund, a merchant's refund or a
  provisional credit to the original. Booked by sign, a bounced payment to a founder
  became a founder's loan. Such a row is now the original undone.
- **`status` has no documented default.** The draft said "omit it and every status
  comes back"; nothing says so. All six are sent by name.
- **The synthetic "Transfer" was a trap.** Appended to internal and Treasury transfers so
  the word matcher would pair them, it let a sweep (already bank-to-bank) or a
  checking→savings half pair with another bank's same-amount row, and the matcher's three
  days miss transfers between Mercury's partner banks. Mercury's own halves are now
  paired by kind and account within a week, and no words are added.
- **A capped full pull never progressed.** `/transactions` walks ascending; a pull past
  the cap held the cursor and re-read the same oldest rows every sync. Full pulls go a
  year at a time.
- **The first sync's `start` rested on two guesses** (the time zone of a date-only start,
  and no row predating its account). It is now a fixed floor, 2017-01-01.
- **45 days was too short for its own reason**: 30 business days across the year-end
  holidays is 47 calendar days. 60 now, plus a postedStart walk for checks cashed months on.
- **Also:** the organization check runs at every sync, not only at paste, and a token
  changed mid-sync books nothing; 1070's own statement/opening-balance history blocks the
  connect; a held 1070 keeps "Mercury" in its name; card rows are the purchase side
  whatever their sign; an unknown status is said; a changed row stops being said once its
  transfer is reversed; and `syncProblem` no longer reads "$401.00" in a note as refused
  credentials.

Refuted, for the record: that rawPayload storing counterparties' routing details is a
Mercury gap (every feed stores its provider's row as it came — Wise's carries the
sender's account — so trimming it is a policy for all of them, not this one), and that
an opening-balance offer papers over a dropped Mercury row (Brex has the same button;
Books against the bank shows the difference first, and the offer is a person's choice).

## What review round 2 overturned (2026-10-18)

20 confirmed of 30, about a dozen distinct once the lenses' overlaps are merged — and
several were round 1's own fixes, half applied:

- **A failed payment and its linked refund.** Round 1 booked the refund as the original
  undone but kept skipping the original when the pull found it already `failed` — an ACH
  return shows on the payment as failed — so 1070 sat the amount above Mercury. A failed
  or reversed row linked to its own undoing row now books, so the two net.
- **The undoing used the return's own words**, not where the original went: a returned
  Brex card paydown landed in 6900 and left 2000 short. It now finds the original
  (this pull, then the books) and books against its other side; if a person already
  deleted or reversed the original, the undoing isn't booked.
- **The post-sync pass read direction from the sign**, so a card refund or a return
  still in 6900 could be re-filed as revenue. It reads the bucket now — a fix Wise's
  card refunds needed too.
- **Sweeps were still matcher candidates.** Round 1 dropped the "Transfer" suffix but
  not the sweep itself: a $50k sweep could pair with another bank's $50k deposit and
  rewrite away its 1200 line. An entry already bank-to-bank is never a transfer half now,
  and Mercury's internal-transfer halves never reach the word matcher.
- **Cash by code** (see above), the vanished check's date-only boundary (a one-day
  margin now; a rejected row isn't "gone"), reversed halves blocking a retry's pairing,
  and the cursor reset counting tombstones.

Refuted: that sending all six statuses hides a status Mercury might add (the enum is
closed in the OpenAPI, the unknown-status branch still fires if the filter is ignored,
and the alternative is the undocumented default); that walkPages trusts a missing cursor
(Mercury's own recipe documents nextPage's absence as the end); that IO rows on a
deposit account are dropped silently (a documented, deliberate skip); and that a
deleted 1200 should be re-seeded for sweeps (S60: a default the founder deleted stays
deleted).

## What review round 3 overturned (2026-10-18) — the last round

15 confirmed of 21, about eight distinct; the count fell each round (28 → 20 → 15), and
the skill's three-round bound stops it here. Remaining unknowns go to the sandbox.

- **The reading of a relation's direction was a guess marked as docs.** Nothing says
  whether `ReturnToOriginalTransaction` sits on the return or on the original; read
  backwards, a return books as income and a failed original drops out. A tripwire now
  holds both rows of a pair back — and says so — when an "undoing" is older than what it
  undoes. The sandbox decides the reading (live_probe).
- **Round 2's bank-to-bank exclusion over-reached**: a Brex row filed onto 1070 before
  Mercury was connected could no longer pair with Mercury's own half, so 1070 counted the
  money twice. Such an entry now pairs with that other bank's own row only.
- **A rebuild lost an undoing's account**, so a returned Brex paydown left the card and the
  pair stopped netting. The original's account code is stored on the undoing row
  (`fracUndoneCode`), as Ramp's payload carries the paying bank's label.
- **Also:** a linked card refund goes where its charge went (ahead of the card rule); the
  reversals of a fee, a fee rebate and a provisional credit are undoings too; a failed Ramp
  payment that Mercury returns is settled for Ramp's sync, not reversed twice; weekly
  same-amount savings moves pair with the nearest half; a sweep books to 1200 only while
  1200 is a bank.

Refuted: a Mercury-named 1070 losing its rules before Mercury connects (they fall to the
categoriser, and the guard is right to treat it as Mercury's); an undoing processed
before its original within one incremental pull (rows are now sorted oldest first
anyway); `end` defaulting to the current day losing today's rows; rule learning still
reading direction from the sign (needs a cross-direction key collision; noted, not
changed).

## What the sandbox said (2026-10-18)

A sandbox token, GET only: nine deposit accounts, an IO card, 148 transactions.
`pnpm run verify:mercury` (a throwaway Postgres, the sandbox) passes 134 checks: the
connect check, a first sync with no errors, **every deposit account's booked rows equal
Mercury's balance to the cent**, a second (incremental) sync that books nothing, the
sandbox's own internal transfer paired, and a rebuild to the same balance.

Confirmed: the `secret-token:` prefix is required (Mercury says so in its 401); `kind`
is `checking`/`savings`; every filter filters (`accountId`, `start`, `postedStart`,
`end`, `status`); `page.nextPage` is the cursor; a relation is named from the row that
carries it — the reading round 3 couldn't verify, and the tripwire guards.

Overturned, and fixed the same day:

- **Card refunds come as kind `other`**, with a `cardId` — not `debitCardCredit`. By
  sign they'd have booked as income. A row with a card is a card row now.
- **The IO card's autopay is kind `other`**, counterparty "Mercury Credit" (the credit
  account's id), and a refund of it comes back the same way. A payment to or from the IO
  card is on the purchase side now (`fracIoPayment`, from GET /credit, best effort).
- **A fee and its reversal share one `createdAt`**: oldest-first didn't guarantee the
  original books first. Ties put the undoing after, and a fee's undoing falls back to 5900.
- **Rows predate their accounts' `createdAt`** — what round 1's fixed 2017 floor was for.
- **Attachments are signed S3 links with temporary AWS credentials.** Stored rows keep
  their names, not the links.

## The IO card (2026-10-18)

Built once the sandbox had shown its shape: charges are `creditCardTransaction` rows on
the IO credit account's own id; its autopay is a kind-`other` row on checking whose
counterparty is the credit account ("Mercury Credit"), mirrored on the card; and the
credit account's sent rows tie out to its balance.

- **2020 Mercury IO Card**, a liability, seeded `since: 4`. The card's own rows book onto
  it, signed like Ramp's card; charges are dated when made, as Brex's are (S29).
- **Payments book once, from checking**, as Brex's card feed leaves its paydowns to the
  bank: DR 2020 / CR 1070. The card's mirror of the same payment is skipped. (Booking both
  and pairing them, Ramp-style, needs a clearing account; here both sides are in one
  feed, always pulled together, so one is enough.)
- **Before the card books** — no IO card yet, or a company's own account at 2020 — an
  autopay is the spend, on the purchase side. Once card rows exist, the earlier payments
  move onto 2020 (`rebookMercuryIoPayments`, after every Mercury sync), or the spend would
  count twice: once as the lump payment, once as the charges.
- **The card goes live at one recorded moment** (`mercuryCardSince`), once its whole
  history has booked. Code review found the first version moved every past autopay onto
  2020 while a company already syncing had pulled only the card's last 60 days — months
  of spend would have vanished — and that a sync and a rebuild could disagree about
  whether the card was live. Now the first sync to see a card pulls everything, books the
  card only if that pull was complete, and the stamp is what both read. A payment that
  can't move (matched, reversed, closed period) is said, not skipped.
- **An IO payment never reaches the word matcher.** The live run caught one pairing with a
  refund from the card on another checking account, because the test company's name
  contained "Mercury": the net was right, the shape wasn't.

Measured: `verify:mercury` live, 168 checks — 2020 owes exactly the IO account's balance
(−$1,881.00), every autopay pays the card, a rebuild leaves 1070 and 2020 unchanged, and a
card that joins a company already syncing comes in whole on the next sync, its earlier
autopays moved onto it, to the same balance.

## Still unmeasured

`spec.yaml → live_probe.still_open`: `reversed` and `blocked` rows, and a return linked to
a failed original (the sandbox has none); Treasury (no account in the sandbox); and
production-only behaviour (token expiry, a 429).
