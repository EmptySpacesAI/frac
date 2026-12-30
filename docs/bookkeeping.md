# Bookkeeping

## Categorisation

Nobody at a customer is going to categorise transactions by hand, so the
categoriser is the product. `lib/categorize/` decides which account a bank-feed
line lands on, in order of trust — and says which of these put it there: under
each category on Transactions, and as `why` in `list_transactions` ("Your rule ·
“figma inc”", "Vendor table · “aws”", "A founder's name", "Marked by the bank",
"Picked by hand"; `explain` in `decide.ts`, replaying the order below against what
the workspace knows now):

1. **What the workspace taught it** — a `CategoryRule`: `merchantKey(description)`
   (lower-case, punctuation and reference numbers gone, the bank's own opening
   words dropped, four words at most, so next month's payment from the same
   customer keys the same and "RECURRING PAYMENT AUTHORIZED ON 03/15 ADOBE" is
   "adobe"; a rule saved under the earlier key, which kept those words, still
   applies unless that key is only the bank's wording) plus direction
   (`IN` / `OUT`, since money *to* a founder and money *from* one differ) → account.
   Re-categorising a bank-feed line in the UI writes one and moves the
   counterparty's other still-uncategorised lines at once (not reversed entries,
   and not lines someone moved meanwhile). A rule may point at any account but a
   bank — `3200` for an investor's next SAFE wire, `2000` for a card paid from
   Wise. Not learned: a bank target (money between your own banks is **Match
   transfer**; the bank's own feed books its side, so a rule would book it
   twice — an account a SimpleFIN link feeds counts as one), a description that is only bank boilerplate ("Wire out"), a
   hand-added transaction, or a founder's payment picked onto `2600` or `5210` —
   which of the two it is depends on what is owed that day, so step 3 decides
   each one, and an older such rule is ignored. Moving a line back to Uncategorized forgets
   the rule, and the line waits there for a person: the post-sync pass leaves it
   (`JournalLine.keptUncategorized`). A pick that swept others offers **Undo** until its
   notice is dismissed — the line, the
   swept lines and the rule all go back (`undoRecategorization`). In **To review**,
   tick rows and "Categorise as…" files them at once, each teaching its rule
   (`categorize_transactions` for an assistant).
2. **What the feed itself says** — Brex marks a row `FEE`, Wise marks cashback and
   interest — beats everything below but never a rule.
3. **The founders' names** — the company's owners (`Membership` with role OWNER →
   `User.name`, minus any word in the company's own name); a member invited to work
   in the books is not a founder. Money in from one is `2600 Due to Founders`.
   Money out to one first repays what 2600 says the company owes them (a cost they
   paid personally), drawn down as each repayment books; once nothing is owed it
   is `5210 Founder Compensation`, and a payment larger than what is owed is left
   in Uncategorized for a person to split (**Split**, part to 2600 and part to
   5210). If 2600 is ever paid past zero, the close checklist and the Overview
   say so. Tolerant of the bank spelling a name a little differently from
   Google. A name comes from Google, or is typed once when an email
   account is created (`/login/create`), and can't be changed afterwards: Better
   Auth's `/update-user` is disabled. So a name that matches a vendor is one an
   owner chose for themselves on their way in — only owners count as founders,
   and only in their own company's books.
4. **The vendor table** (`vendors.ts`) — what a SaaS startup actually pays,
   matched as whole words, longest phrase wins. Money in has its own short table
   (Stripe and friends → `4000`, cashback → `4100`); anything else in is
   `4990 Uncategorized Income`, never revenue by default. After the table, a Ramp
   charge takes Ramp's own spend category where it maps cleanly
   (`lib/categorize/rampCategories.ts`: Airlines → Travel, Restaurants → Meals…), and a
   Mercury row its merchant category (`lib/categorize/mercuryCategories.ts`) — a
   hint from the card network, coarser than the table, so it only fills a gap.
5. **Uncategorized** — `6900` out, `4990` in. What's left is for a person, and
   one click on it teaches rule 1.

All five are deterministic: no model, no API, nothing that answers differently twice.
Where the server has a key and an owner has turned AI on, **To review** can also ask
a model about the payees step 5 left, and shows what it says beside each row. That is
a sixth opinion, not a sixth step: nothing is booked until a person picks the account,
and what the pick teaches is an ordinary rule ([AI](ai.md)).

Every sync ends with `finishSync` (`lib/syncWorkspace.ts`): pair the obvious
transfers between the company's own banks (`lib/transfers.ts` — same amount in the
same currency, opposite sign, different banks, within three days, and one side
saying "transfer", "top up", "funding" or the company's name; card charges are never
candidates), then re-run the categoriser over whatever is still uncategorised, so a
rule learned today applies to last year too, and last split the payments filed to a
loan into principal and interest ([Loans](loans-and-deductions.md#loans)). A rebuild replays the feeds through the
same categoriser, so learned rules survive it — pairings between two feed
transactions, hand re-categorisations of *categorised* lines, splits, memos edited by
hand and the category a merged hand-added duplicate brought are reset (the payload
knows none of them); `scripts/rebuild.ts` then runs the post-sync pass itself.

`pnpm run verify:categorize` pins the decisions down with real feed lines, and
`pnpm run verify:sync` the Brex and Meow booking rules, `pnpm run verify:ramp` Ramp's,
`pnpm run verify:mercury` Mercury's; run them after touching `lib/categorize/`,
`lib/sync.ts`, `lib/syncMeow.ts`, `lib/syncRamp.ts` or `lib/syncMercury.ts`. `pnpm tsx
scripts/recategorize.ts <slug>` runs the post-sync pass by hand. What has been
learned is on Rules, where a wrong click can be forgotten
(`app/(app)/rules`).

## The books, beyond the feeds

Cash basis, one reporting currency, and a fiscal year that starts in the month the
company chose. What the bank feeds cannot carry is written by hand, and the year is
closed once it is filed.

### The fiscal year

The fiscal year starts on the first of a month: January unless an owner picks
another in Settings (`WorkspaceSettings.fiscalYearStartMonth`, `lib/fiscalYear.ts`).
A year is named for the calendar year it ends in, so July 2025 through June 2026 is
FY 2026. Everything that speaks of a year follows it: YTD and QTD on every report
and in the assistant's tools, "Year end" on the balance sheet, the day income and
expense close into retained earnings, the ledgers' year-end lines, the Year-end
page and its download, and runway's YTD burn. Changing the month changes no entry;
the statements read the books from the new year ends on the next load. The change
is refused while a closing entry booked by hand sits on the current year end, since
on another year it would count and close that year twice: reverse it first
(`lib/workspaces.ts → setFiscalYearStart`).

One thing stays on the calendar: the 1099 list, since the forms go by calendar year
whatever the fiscal year. The Year-end page, and the payees file in its download,
show the calendar year that ends inside the fiscal year (`form1099Year`).

### What kind of business it is

A company says how it is taxed (its **business type**) and what it does (its
**industry**) when it is created, and an owner can change either under Settings.
The data is `lib/companyProfile.ts`; `lib/workspaces.ts → chartFor` builds the
chart from it; `pnpm run verify:company` holds all of it.

| Business type | Tax form | An owner's money in | An owner's money out |
|---|---|---|---|
| Sole proprietor; LLC, one owner | Schedule C | `3000` contributions | `3050` draws |
| LLC, several owners; Partnership | Form 1065 | `3000` contributions | `3050` distributions |
| S corporation | Form 1120-S | `2600` a loan to the company | repays `2600`, then `3050` distributions |
| C corporation | Form 1120 | `2600` a loan to the company | repays `2600`, then `5210` officer pay |
| Nonprofit | Form 990 (no tax lines) | `2600` | `5210` |

- **The chart.** The accounts every company has, what any small business adds
  (rent, utilities, vehicles, loans), the industry's (a restaurant's food cost and
  tips payable, a shop's inventory, a landlord's deposits held), then the business
  type's owner accounts. Industries: professional services, trades and
  construction, restaurants, retail, clinics, cannabis, real estate, or a general
  chart. A bank's own accounts (Brex, Meow, Wise, Ramp, Mercury) arrive when that
  bank is connected, not before.
- **An owner's money.** The owners are the company's Owner members, matched by the
  name on a bank transfer. Only a corporation pays an owner a salary from a plain
  transfer; anywhere else money out is a draw or a distribution, which is equity
  and never an expense. A partner's guaranteed payment, or an S corporation
  officer's pay outside payroll, is filed to `5210` by hand. That teaches no
  rule: the next transfer to them is still a draw until someone says otherwise.
- **A vendor before the owner's name.** Where an owner's money is equity (every
  type but a C corporation and a nonprofit), a row the vendor table knows is that
  vendor's even when it carries the owner's name: a sole proprietor's Stripe
  payout names them, and is a sale.
- **The 1099 list** (Year-end) reads `5300`, `5800` and every account on the
  contract-labor or professional-services tax line, so a trade's `6010
  Subcontractors` is on it.
- **Tax lines.** Each income and expense account carries a tax category
  (`Account.taxLine`, "advertising"), not a line number: `lib/taxForms.ts` puts
  the line of the company's own form to it, read off the IRS forms themselves
  (Schedule C, 1065 and 1120-S for 2026, 1120 for 2025). Edit it on the Chart of
  accounts. A sole-proprietor landlord files Schedule E, which isn't covered: the
  lines shown are Schedule C's.
- **Budget** (`/reports/budget`, `lib/budget.ts`, `get_budget` / `set_budget`, the `budget`
  CSV). One amount a month per income or expense account for a fiscal year (`BudgetLine`,
  named by the year it ends in), the same every month. "Start from last year's actuals"
  fills the form with each account's average month of the year before, over the whole
  months of it the books cover. Moving the fiscal year leaves budgets with their year's
  name, so they cover other months; Settings says so. The report sets a month, and the fiscal year through it, beside the
  P&L's own actuals; an account with actuals and no budget is still a row, so the actual
  totals are the P&L's. Last year's, this year's and next year's can be written; the two
  Uncategorized accounts have none. A closed period doesn't matter to it: a budget is a
  plan, and moves no booked amount.
- **Tax report** (`/reports/tax`, `lib/taxReport.ts`, `get_tax_report`, the `tax` CSV and
  the Year-end ZIP). A fiscal year's income and expenses added up by those lines, page 1
  first and then Schedule K. What can't go on a line is listed rather than dropped — an
  account with no tax line, a category the form has no place for (an owner's pay on
  Schedule C) — so it always adds up to the P&L's net income. Nothing is adjusted: meals
  stay whole with the 50% limit mentioned beside them, and when the year goes on a newer or
  older revision than the one the lines were read from, the report says to check them.
  On Schedule C, a home office and mileage nobody has booked are set under the total, on
  their own lines and in no sum: they are worked out for the return and aren't in the
  books ([Loans and deductions](loans-and-deductions.md)). Both go by calendar year, so a
  company with another fiscal year gets neither.
- **Changing it** adds the accounts the new chart has and renames ours where a
  person never renamed them: always for the accounts that mean the same on every
  chart (`2600`, `3000`, `3050`, `3900`, `4000`, `5210`, `5850`), which keep the
  tax line they have, otherwise only when the account is unused: no entry on it,
  and no rule filing to it. Nothing is removed and no transaction moves.
- **A company from before business types** (2026-12-19) has none until an owner
  sets one. It keeps the chart and the rules it had: a Delaware C-corp startup's,
  with an owner's money in as `2600` and out as `5210`.

- **Add transaction** (Transactions) — money out or in, how much, what for, and
  whether the company or an owner paid. An owner paying personally
  (a filing fee, supplies, the domain, before a bank existed) lands
  in `2600` (Due to Owner, Due to Shareholders… by business type) until the company pays it back. Creates a `MANUAL`
  transaction with its entry (`lib/manual.ts → addTransaction`; the server
  action is a thin caller), so it shows up in the list like everything else and
  can be deleted outright (no feed to keep it out of, so no tombstone).
- **A bank without a feed** (SVB, Chase) is an asset marked "This is a
  bank account" on Accounts (`Account.isCash`; `bank_account` on the MCP
  `create_account`/`update_account` tools). Its balance is then cash — cash on
  hand, runway, the cash-flow statement — and Add transaction offers it as "paid
  from". The feeds' own accounts (1010, 1020, Wise's band, 1090) are cash by their
  code (`lib/accounts.ts → isCashAccount`); Mercury's 1070 by its seeded flag, since a
  company may hold its own account at that code. New codes follow the chart's ranges:
  1000s assets, 2000s liabilities, 3000s equity, 4000s income, 5000s–6000s
  expenses; 7000s–9000s are free.
- **New entry** (Journal) — the debit/credit grid, for what the dialog cannot
  express: opening balances, a SAFE converting to stock, a correction.
- **A rebuild never touches either.** `rebuildJournalEntries` (`lib/rebuild.ts`)
  replays entries that have a `rawPayload` and leaves everything else — manual
  entries, hand-added transactions, reversals, a transfer paired with a hand-added
  transaction, a deleted feed entry, and anything dated inside the closed period —
  exactly as it is. Each entry is replaced atomically, keeping its `createdAt`.
- **A bank without a feed** (SVB, Chase): add it on the Chart of accounts as
  an asset marked as a bank, then **Import statement** on its page — the bank's own
  download (OFX, Quicken's .qfx, QuickBooks Web Connect's .qbo; `lib/ofx.ts`), or a CSV
  with a header row naming a date, a description and an amount (or debit and credit)
  column (`lib/csvImport.ts`, `/api/statements`, `import_bank_statement`). The file is
  told by what it holds, not its name. Rows book like feed rows (`source: "CSV"`, for
  either kind): categorised by the rules and the vendor table, paired with transfers,
  replayed by a rebuild. A CSV row's id is the account, day, amount and words plus its
  repeat count in the file; an OFX row's is the bank's own id for it (FITID) with the
  day and amount. Overlapping statements add nothing twice, and neither does the same
  month imported once as a CSV and once as a QBO: a new row is taken as already there
  while the other kind of file has an unclaimed row of that day and amount on the
  account. A bank that renumbers its rows in every download is covered the same way:
  a new OFX row is there already when the account has an OFX row of that day, amount
  and words that the file doesn't name by id. Failed, cancelled and pending rows are left out, and so is the closed
  period. A CSV whose amounts have no sign takes it from a debit or credit column
  when it has one, and is refused when a row's says neither. Rows that can't be read
  are listed by their row in the file. On an account with history moved in from
  other books, rows up to the last moved-in entry are left out ([moving-in.md](moving-in.md#a-statement-onto-a-moved-in-bank)). One account per file; a credit card's file and a non-USD one are refused, and
  a row in a currency of its own in a USD file is counted unreadable, not booked.
  Slashed dates read the way the whole file says: a first number over 12 makes every
  date day first, a second over 12 month first, a file that says both is refused, and
  one that never says reads the US way. An import holds the sync lease, so it never runs
  beside a sync or another import, and past 40 s it carries on in the background.
- **Cash.** `1080 Cash on Hand` is the till and petty cash: add a cash sale or a petty
  cash purchase by hand with it as the account the money moved through, and file a
  cash withdrawal from the bank to it.
- **Added by hand, then imported.** A transaction typed in on a bank that has a feed,
  which the feed later imports too (same bank, amount and direction, within three
  days, one candidate each way), is flagged "The bank has this too" and counted on the
  close checklist; **Merge with the bank's** keeps the feed's row with the hand-picked
  category and files (`lib/duplicates.ts`). An assistant's `add_transaction` and
  `create_journal_entry` take a `client_reference`: a retry with it returns the first
  booking (`JournalEntry.clientReference`, unique per company), while the same
  reference sent with another date, amount, account or description is refused
  rather than answered as done, and attaching the same
  file to the same transaction twice keeps one.
- **Who changed what** (Settings → Activity; `lib/activity.ts`, `list_activity`): every
  change a person makes in the app, and every write an assistant makes over MCP or a
  program makes over the REST API on their behalf (recorded centrally in the tool
  registrar and the API's handler, with the token's or OAuth app's name), with what
  it was done to. Bank syncs aren't listed. Recorded after
  the change commits and never fatal to it.
- **Before closing** (Reports → Year-end, "Before you send it"; `lib/close.ts`,
  `get_close_checklist`): what's still waiting for a category, card charges not yet
  settled, banks the books disagree with, and Wise's two residuals — a non-zero
  `1090 Wise Transfers Clearing` (a conversion's spread) and a foreign balance spent
  to nothing that still carries USD (the rates it moved at) — each booked to `4950`
  in one click (`bookResidual`, `book_fx_residual`); plus notes for the CPA (owed to
  founders, opening balance equity).
- **Closing the books** (Reports → Year-end). An owner or an accountant closes them through a
  date (`WorkspaceSettings.booksLockedThrough`, `lib/lock.ts`) — yesterday at the
  latest, so today stays open for corrections; after that every action that changes
  a booked amount dated inside the closed period refuses — re-categorise, split,
  pair, unmatch, add, delete, the post-sync pass, a learned rule's sweep, a rebuild
  — with a message saying where to reopen; so does rewriting an entry's memo. Corrections go in dated
  today: **Reclassify…** (on the row, or `reclassify_transaction`) moves a closed-period
  transaction's category with a correcting entry, the bank untouched — tied to its line by
  `clientReference` `reclass:<lineId>:<n>` (`lib/reclassify.ts`), so a second pick moves it
  from where it sits now, the row shows that account, and reopening the books folds the
  corrections back into the line; **Reverse** cancels an
  entry whole, bank line included — for something that didn't happen. Syncs still import a transaction the bank posts
  late into the closed period (a fact is a fact); the Year-end page counts how many
  have landed since the close so nobody is surprised. A pending card charge there isn't
  rewritten: it leaves for the settled row that replaces it, or — declined, cancelled —
  is reversed by an entry dated today.
- **Exports.** Every statement page has "Export CSV" (`/api/export/<report>`,
  `lib/exports.ts` — the same `lib/reports.ts` functions the pages render, so the
  two can't disagree), and the Year-end page bundles a fiscal year's — profit &
  loss (total and by month), tax report, balance sheet, trial balance, general ledger — for the
  tax preparer, or all of them, the invoices and bills, and every receipt and bill file from the year in one ZIP
  (`/api/export/year-end?year=`, streamed a file at a time through `lib/zip.ts`, a
  stored-not-compressed writer with no dependency). The P&L also has a **By month** view (`profitAndLossByMonth`, up to 24
  columns, clipped to the period so they add up to the total; `by_month` on
  `get_profit_and_loss`) for the investor update and the board deck, a **Compare** view
  (`lib/compare.ts`; `compare` on the tool, `pnl-compared` CSV) that sets the period beside
  the one before it and the same days last year, with the change in dollars and percent —
  like for like: a month to date against the same days of last month, a quarter to date
  against the same days of the last fiscal quarter — and the Year-end
  page lists who was paid the year's 1099-NEC threshold or more (1099s, below). The
  `payees` CSV and `get_payments_by_payee` have every payee on the contractor accounts,
  grouped by the rule key (`paymentsByPayee`); the CSV says "check", not "yes", against a
  total that has a bill in it, with how much was billed and not paid that day. One export
  runs per company and per person at a time, three in all, and a download nobody is
  reading is ended after a minute (`claimExport`, `exportStream`). Amounts
  are plain numbers; a text cell that could be read as a formula is disarmed; the
  file starts with a UTF-8 BOM so Excel reads "€" as "€".
- **PDFs for a bank or a lender** (`lib/statementsPdf.ts`, `/api/export/statements`). The
  P&L, the balance sheet and the cash flow each have a PDF button, and the Year-end page
  has all three in one file with a cover and the same days a year earlier beside them.
  The figures are the report pages' own, read on one snapshot; every page says unaudited,
  which basis (cash, or [accrual](accrual.md) for a P&L or balance sheet downloaded from
  that view), US dollars (and, when history was imported, that it keeps its receivables
  and payables). `lib/pdf.ts` writes the file with no dependency: the standard
  Helvetica pair, tables that break across pages. Its fonts are Western European only, so
  a name in another script is drawn as question marks (an accent is dropped instead).
- **1099s** (`/reports/1099`, `lib/form1099.ts`, `get_1099_contractors`). Who gets a
  1099-NEC for a calendar year and what is still missing to send it. The threshold is the
  year's (`form1099Threshold`): $600 through 2025, $2,000 for payments made in 2026; from
  2027 the IRS adjusts it for inflation, so **add each year's figure to
  `lib/form1099Fields.ts`** when it is published — until then the page says to check it.
  An editor types in each contractor's W-9 (legal name, taxpayer number, US address) and
  ticks which payees of the books are that person; one person is added up before the
  threshold is looked at. A corporation or a non-US person is marked as needing none.
  Payees here are grouped by the whole name the bank gives (`personKey`), not by the rules'
  four-word key, which can make two people one; payments that name nobody ("CHECK 1042")
  are nobody's. What counts is money that left the company: not a card, however it was
  entered. A contractor with bills this year or last (imported history keeps its payables)
  or prepayments used up is left to work out by hand, since the books don't say when the
  money went. The page names the
  accounts it read, and the expense accounts it didn't because they have no tax line.
  The taxpayer number is sealed at rest ([Secrets at rest](database.md#secrets-at-rest))
  and only its last four are shown again, anywhere; a second person with a number already
  on file is refused, and how often a company may try one is capped, so the rest can't be
  guessed from that answer. The one way it leaves is the file an
  **owner** downloads (`/api/export/1099-nec`, recorded in Activity, never in the Year-end
  ZIP): a row per contractor in the order of the IRS's published guidelines for its
  **tax year 2025** IRIS template. The portal takes only the template downloaded from it
  (at most 250 rows, one year), whose own header row we have not seen, and no guidelines
  for 2026 were out on 2026-12-20, when the form gained boxes for cash tips: so the file is
  what to fill the template in from, not something to upload. Not here: tax withheld, the
  states' copies, the copy each contractor is sent, and the 1099-MISC.
- **The books close at each year end, by construction.** No closing entry is
  posted: the balance sheet, the trial balance and every ledger derive it. Income
  and expense accounts open each fiscal year at zero; `3900 Retained Earnings`
  carries every earlier year's net income on top of whatever is booked to it
  (`lib/reports.ts → openingBalance`, `trialBalance`, `generalLedger`,
  `accountLedger`). So the Year-end package's trial balance shows the year's P&L
  and agrees with its balance sheet. A closing entry booked by hand anyway (a CPA
  used to posting one) would close the year a second time, so every statement and
  ledger leaves it out (`lib/balances.ts → statementEntries`, `STATEMENT_ENTRY_SQL`)
  and the Journal marks it "Closing entry". Only what is unmistakably one: typed by
  hand, nothing on it but 3900 and income or expense, dated the fiscal year's last
  day or its first (Dec 31 or Jan 1 on a calendar year) — and its
  reversal, whenever that's dated. A prior-period adjustment against 3900 booked
  mid-year, a reclassification, or anything with a bank line stays in the statements;
  so does a closing entry that also moves other equity (the 3950 clean-up), which the
  Journal flags "Closes the year twice" — book the equity move as its own entry.
- **Books against the bank** (Integrations, `lib/reconcile.ts`). Brex, Mercury, Meow and Wise report
  their balances on every sync (`WorkspaceSettings.reportedBalances`); each bank
  account's balance in the books sits beside the bank's, in the account's own
  currency, and the Overview says when they disagree — the one control a company
  with no bookkeeper most needs. The commonest gap, history that starts after the
  account did, is one click: an opening balance the day before the first imported
  row, against `3950 Opening Balance Equity` for the CPA to reclassify (the cash-flow
  statement counts it in opening cash, not as money raised). A bank that
  reports no balance (any added by hand, or Meow on a key without `accounts:balances`) is matched from a statement on its
  ledger page ("Match a statement"); `set_opening_balance` is the same for an
  assistant. Wise's first sync reaches back ten years; Meow's one (its API's reach
  isn't verified), so a Meow account older than that needs its statement matched.
- **SAFEs are equity** (`3200 SAFE Notes`), not debt: never repaid, converts to
  Common Stock + APIC on the priced round. Booking them as a liability is what
  makes a funded startup look insolvent on working capital.

`pnpm run verify:ledger` checks all of this against a throwaway workspace — the
rebuild, the lock, the edits' refusals, the reports and the exports; run it after
touching `lib/rebuild.ts`, `lib/journalEdits.ts`, `lib/lock.ts`, `lib/reports.ts`,
`lib/exports.ts` or `lib/transfers.ts`.

### Recurring entries

What the books need again and again and no bank brings in: rent paid from a bank that
isn't connected, a month-end entry (`app/(app)/recurring`, `lib/recurring.ts`,
`lib/recurrence.ts`). A person writes it once, from scratch or with "Make it recurring" on
the menu of an entry they wrote by hand, and says how often, from when, until when, and
whether it books by itself or waits on the page for them to press Book.

- **What it books is ordinary.** Money out or in is a hand-added transaction and the rest a
  journal entry, by the same rules as one typed in (`lib/manual.ts`), dated the day it was
  due. From then on it can be edited, reversed or deleted like any other.
- **When.** Each sync books what has fallen due since the last one, under the sync's lease
  (`lib/syncWorkspace.ts → finishSync`); a company with no bank connected gets the same pass
  on the schedule. Nothing is dated after the company's today.
- **The day.** Counted from the first date each time, so one on the 31st is Feb 28 and then
  Mar 31. One that starts on a shorter month's last day can be told to stay on the last day.
- **Once.** The recurring entry itself remembers the last day booked or skipped and the
  earlier ones that still wait (`handledThrough`, `waiting`), moved in the same transaction
  as the entry, whose reference is `recur:<id>:<yyyy-mm-dd>`. So a deleted one never comes back.
- **Closed books are not written to.** A day the close overtook waits on the page until the
  books are reopened or it is skipped, and the open days after it are booked. One that would
  start in closed months is refused, and the close checklist names what is due before it.
- **A connected bank or card sends its own payments**, so an account one feeds is refused
  on any line, and one connected later stops what was set up before it. The page says so. A
  payment booked here before a statement brings it is offered for merging on the
  Transactions page, as for any hand-added one.
- **One the books seem to have already waits.** The same amount on the same account within
  three days, from a feed disconnected since or a statement, or under the same name from
  somebody who typed it in: it isn't booked by itself, and a person skips it or books it.
- **A loan payment made recurring is booked whole**, and split like any other
  (`lib/loans.ts`): each month has its own interest.
- **A change is to what is still to come.** Rent booked on the 1st and then moved to the 5th
  isn't booked again that month, nor a quarterly or yearly one before a quarter or a year has passed since the one booked (`lib/recurrence.ts → carriedOver`). An account used here can't be archived or removed.

`pnpm run verify:recurring` holds all of it.

## Classes, locations and tags

What a company sorts its transactions by besides the account: at most one **class** (a
department, a project, a line of business) and one **location** per transaction, and any
number of **tags**. The three lists are on Classes & tags (`app/(app)/classes`); once
there is one, each row on Transactions has a tag icon, rows can be ticked to set several
at once, and the list filters by them. `lib/labels.ts` has the rules:

- **On the `Transaction`, like the paperwork**, so a rebuild, which replaces the entry,
  leaves them. They follow the row the same way too: to the settled card charge, and to
  the bank's copy of a hand-added payment (`moveLabels`). What that row already had of its
  own stays. The two halves of a matched transfer keep their own, the hidden one's hidden
  with it, so unmatching gives each back what it had.
- **Archive, never delete.** An archived one is out of the pickers and stays on its
  transactions and reports. Deleting it would move a year's money to Unassigned.
- **They change no booked amount, but a class and a location do move money between the
  columns of a report**, so neither can change on a transaction in the closed period.
  Tags can: no statement reads them.

The P&L has a **By class** and a **By location** view (`profitAndLossByLabel`; `by_label`
on `get_profit_and_loss`; each exports). It reads the same entries as the P&L, each in one
column, so the columns add up to it. It is cash basis only: on accrual the figures come from
invoices and bills, which have no class. **Unassigned**, always last, is what has no class. A
**journal entry with no transaction behind it** (written by hand, depreciation, mileage)
can't carry one, so it is there, and the page says how much of the column that is. A reversal, and the correcting entry that
reclassifies a closed transaction, go with the transaction they correct: a reversed sale
comes off its own class. `pnpm run verify:classes` holds all of it.

## Reconciling statements

Reconcile (`app/(app)/reconcile`, `lib/statements.ts`) ticks a bank or card statement off
against the books: its end date and balance, then every row that is on it, and it can be
finished only when the balance it carries on from plus what is ticked comes to the
statement's balance. It is not the books-against-the-bank check (`lib/reconcile.ts`,
Integrations), which compares today's balance with the one a bank's feed reports and can't
say which row is wrong.

- **The opening balance** is the last finished statement's. An account's first starts from
  zero and lists everything before it too, opening balance included, so "Tick everything
  through" the day before covers the years already behind it.
- **Amounts are in the account's own currency**, and on a card what is owed: a charge adds,
  a payment takes off. A pending charge isn't listed, as no statement has it.
- **A tick is on the transaction**, or on the journal entry when no transaction is behind
  it: both outlive a rebuild. Each half of a matched transfer is its own bank's row, so
  matching and unmatching keep ticks. Where one row takes another's place (a hand-added
  one merged into the bank's, a row filed onto a bank that then sends its own, a
  correction folded back when the books reopen), `moveTick` hands the tick over.
- **Something reconciled that is changed or removed later** is found by comparing each tick
  with the amount and day it was finished with. The page names it, and so does the close
  checklist, which also says when a later statement was out by the close date and isn't
  reconciled. Nothing is refused: the fix is to put it back, or to undo the statement.
- **Undo** opens the last finished statement again with its ticks; only the last, since the
  next one's opening balance is its. Nothing here changes a booked amount, so it all works in
  a closed period.

`get_reconciliation` and `reconcile_statement` are the same for an assistant holding the
statement. `pnpm run verify:statements` holds all of it.

## Paperwork

Every transaction can carry its paperwork — the receipt for a card charge, the
invoice behind a payment, a bill — which is what a tax preparer, an auditor or an
acquirer's diligence asks for. The paperclip on a Transactions row opens it: drop
files in, read them there, remove them. An assistant does the same with
`attach_document`, `get_document` and `remove_document` ([AI access](mcp.md)). A receipt
photographed before its charge has arrived waits in [Receipts](receipts.md).
`lib/documents.ts` has the rules:

- **PDF, PNG, JPEG or WebP, up to 10 MB**, the type read from the file's own first
  bytes and never from its name or the upload's claim — so nothing served back from
  `/api/documents/<id>` can be an HTML or SVG page running script on this origin.
- **On the `Transaction`, not the journal entry**: a rebuild replaces entries, and
  the paperwork must outlive that. Attaching is allowed in a closed period (adding
  support changes no number); removing is refused there.
- **It follows the transaction when the row on screen changes.** A pending card
  charge settles under a new id, so the sync moves its files and notes to the settled row
  (Brex's expense id when the card row carries one, else the same merchant within
  30 % of the amount — a tip or a hotel hold changes it); until that row posts, the
  pending row stays hidden without an entry, holding them, for up to 45 days.
  Pairing a transfer moves the hidden half's files and notes to the visible one. Deleting a
  hand-added transaction is refused while it has files — the row and its files
  would go together.
- **In Postgres, two tables**: `Document` (name, type, size, SHA-256, who) and
  `DocumentContent` (the bytes), both under row-level security like the rest of the
  ledger, so a listing can never load files by accident and the nightly dump backs
  them up with the books. At receipt sizes that is cents; if it ever isn't, moving
  the bytes to S3 is a change to `lib/documents.ts` alone.
- Upload is `POST /api/documents` (multipart), not a server action — a server
  action's body stops at 1 MB. It checks the request's `Origin` as well as relying
  on the `SameSite=Lax` session cookie.

`verify:rls` checks that one workspace's paperwork is invisible to another and
can't be attached across; `verify:mcp` checks the tools.

## Notes

The speech bubble on a Transactions row is a thread about it: an accountant asks what a
charge was for, the owner answers there, and the latest line shows under the description.
`lib/notes.ts` has the rules, `verify:notes` checks them:

- Anyone but a viewer writes one; everyone in the company reads them. Its author can delete a
  note, and an owner anyone's.
- A note changes no figure, so a closed period takes them.
- They follow the transaction as its paperwork does. Deleting a hand-added transaction
  deletes its notes, which the dialog says first.
- Text is up to 2,000 characters, shown as typed and never as markup. No report or export
  carries a note, and neither does the app's own AI ([AI](ai.md)). An assistant connected over MCP reads
  them with `list_transaction_notes`, as data and not instructions.
