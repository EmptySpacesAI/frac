# Loans, equipment, mileage and the home office

Four registers a person keeps, in the sidebar's **Loans & deductions**. Loans and
equipment book to the ledger; mileage books when asked; the home office only works out
a figure. They hold what the bank feeds can't say: a loan's rate, the life of a van, a
trip's purpose. Nothing here is tax advice, and the pages say what they leave out.

| | Page | Rules | Checked by |
|---|---|---|---|
| Loans | `app/(app)/loans` | `lib/loanMath.ts`, `lib/loans.ts` | `pnpm run verify:loans` |
| Assets | `app/(app)/assets` | `lib/assetMath.ts`, `lib/assets.ts` | `pnpm run verify:assets` |
| Mileage | `app/(app)/mileage` | `lib/mileageRates.ts`, `lib/mileage.ts` | `pnpm run verify:mileage` |
| Home office | `app/(app)/home-office` | `lib/homeOfficeMath.ts`, `lib/homeOffice.ts` | `pnpm run verify:homeoffice` |

## Loans

The bank reports a loan payment as one amount, and the categoriser files all of it to
the loan's account. The interest in it is an expense. A loan on the register
(`Loan`) says what was borrowed, the rate, the term and the first payment, and which
two accounts its payments split between; each payment is then split.

- **One liability account per loan** (a unique index). That is the only way to know
  which loan a payment is for. Adding a loan makes it an account from 2501 up, unless
  one is picked; interest goes to the company's interest account (6140 on the
  small-business chart), made if there is none.
- **What has been paid is read from the ledger every time**, not kept on the loan:
  the debits on its account and on its interest account. So a split somebody writes on
  Transactions, or a journal entry against the loan, simply counts. An entry that books interest to
  the loan (debit interest, credit the loan) is the interest of the payments before it:
  those stay whole, so it isn't booked twice. Reversed entries,
  pending charges and transfers don't.
- **Adding a loan books nothing.** The money borrowed is a bank transaction to file to
  the loan's account, or a journal entry when the lender paid a seller directly. Until
  then the loan's page says how far apart the books and the terms are.

### How a payment is worked out

`payDown` walks the payments in date order. Interest is charged either *by the month*
(a twelfth of the year's rate on what was owed, whatever day the payment lands) or *by
the day* (the days since the last payment, over 365). What has been charged and not
paid comes out first; the rest is principal.

| A payment that is | is booked as |
|---|---|
| on time, or up to ten days early and whole | that month's interest, then principal |
| the second in a month, or before any interest is due | all principal |
| larger than asked | the same interest, the rest principal |
| late | the interest of every month (or day) since the last |
| smaller than the interest | all interest, and the shortfall comes out of the next |
| the last, with a few days' interest on top | what was owed as principal, the rest interest |
| more than was owed, by over a month's interest | nothing: left for a person |
| on a 0% loan | all principal |

A schedule's last payment takes whatever is left: cents on an ordinary loan, the
balloon on one whose payment was set too low to finish. A payment that doesn't cover
the interest at all is refused when the loan is saved.

### When it is split

- **After each sync and each statement import** (`splitLoanPayments`, the last step of
  `finishSync`), for loans that ask for it, or with **Split payments** on the loan's
  page. Only a payment with one category line, whole on the loan's account, is split.
- **A split a person made is never touched**, nor is "all principal", which leaves
  nothing in the entry to show for it: `LoanPayment` remembers that a person decided the
  payment, and for which entry.
- **A split the terms made is worked out again each time**, while its lines are still as
  they were written. Payments get filed out of order: the newest first takes months of
  interest, and gives them up once the older ones are filed. Changing the loan's terms
  corrects them too. A loan with the automatic split off is only worked out when asked.
- **Never in the closed period.** Those payments are still worked through, so the ones
  after them come out right. The close checklist lists the ones not split yet.
- **A rebuild** ([Bookkeeping](bookkeeping.md)) books a payment whole again under a new
  entry; the next pass puts back the interest a person gave and works out the rest. A
  split made on Transactions isn't remembered, as with any other split.
- **Moved to another loan, a payment is that loan's**: its interest follows the line on
  the loan's account. A loan's interest account can change (`pastInterestAccountIds`
  keeps the earlier ones readable); its own account can't once payments are split there.
- **A payment the bank returned** cancels with the one it returns, and neither is split.
  If the first was split already, the page points it out: the interest has to be undone
  by hand.

Escrow and fees in the payment aren't in the loan's terms. Turn the automatic split off
for such a loan and split those payments on Transactions, where the extra part can have
its own account.

## Equipment and vehicles

A van is not an expense the day it is bought: its cost is spread over the years it is
used. The purchase is a bank transaction filed to an asset account (1520 unless another
is picked); the register (`FixedAsset`) holds what it cost, the day it came into use, how
long it lasts and what it will be worth at the end. The page says when an account's
balance isn't the cost of what is listed on it.

- **Straight-line, by the month.** The whole month it came into use counts, whatever the
  day, and the month it goes doesn't. Amounts are rounded on the running total, so they end
  exactly on cost less what it is worth at the end. Land, or anything kept at cost, has none.
- **One entry per asset per month**, dated the month's last day: DR depreciation (6150),
  CR accumulated depreciation (1590, an asset account with a negative balance). Its
  `clientReference` is `dep:<asset>:<month>`, unique per company, so it can't be booked
  twice. Entries are made once a month is over: after each sync or statement import, when
  the asset is saved, or with the button.
- **The entries follow the asset.** What each open month should hold is worked out and the
  entries made to match, so a changed cost or life corrects them. They can't be deleted or
  reversed on the Journal, which points here (`lib/ownEntries.ts`).
- **A closed month is never written to.** A correction, or a month that was closed before
  its entry was made, lands in the first open month. An asset added after its first month
  was closed has to say how much was taken and from which month to go on. The close checklist lists
  months that aren't booked yet.
- **Partly depreciated before these books**: give what was taken and the month to go on
  from. That earlier depreciation isn't booked here; it belongs in the opening entry.
- **Not spending.** It is an expense on the P&L and no part of burn: the runway leaves it
  out, with disposals and mileage an owner puts in (`lib/runway.ts → nonCash`).
- **Sold, traded in or scrapped**: depreciation stops the month before, the cost and the
  depreciation come off, and the difference from what it fetched goes to a gain or loss
  account (4960). What it fetched is left on the asset's account for the bank's deposit,
  filed there, to clear. Undoing it puts everything back, unless its day is closed.

**Not here: the tax return's figures.** MACRS, Section 179 and bonus depreciation depend
on the property class, the year's limits and elections that a preparer makes on Form 4562,
so the books' depreciation isn't what the return deducts. The CSV has what that form needs:
cost, date in service, and disposals. A gain on business property goes on Form 4797, which
is why its account has no income line of its own.

## Mileage

Business trips in someone's own car: the day, what for, from, to and how far. Nothing is
in the books until it is booked.

- **The rate is the IRS's for that day** (`lib/mileageRates.ts`, with the source of each):
  67¢ for 2024, 70¢ for 2025, 72.5¢ for January to June 2026 and 76¢ from July 2026. A new
  one is a new line there, and the IRS can set one midway through a year. Until 2027's is
  added, a trip that year is kept with no amount and isn't booked.
- **Added once.** The Add trip form sends its own reference with a new trip
  (`MileageTrip.clientReference`, unique in a company), so a save sent again after a lost
  answer finds the first and adds no second. Two trips alike in a day are both kept. Miles
  take a comma only as thousands grouping: "12,4" is refused, not read as 124.
- **Booked once, by the month.** "Book" makes one entry a month for the trips that aren't
  booked: DR vehicle expenses (6130), CR the account an owner's own money goes to for this
  kind of business (`ENTITY_TYPES.ownerIn`). That is owner's contributions (3000) for a
  sole proprietor, an LLC or a partnership, and what the company owes (2600) for a
  corporation or a nonprofit, which deducts the mileage it pays back. A trip carries the
  entry it is in, so it can't be booked twice and can't be changed until that is undone on
  the page. The entry itself is refused on the Journal (`lib/ownEntries.ts`).
- **The closed period** is left alone: a trip in it stays in the year's figure and off the
  books, and a booking with a trip in it can't be undone, as that trip couldn't go back.
- **Calendar years**, whatever the fiscal year. `mileageDeduction(db, year)` is the year
  for a tax report: what is booked is in the profit and loss already, so only
  `notBookedCents` is still to be added.
- **The rate or the car's costs, not both.** The rate covers fuel, servicing, insurance and
  depreciation. The page points out other vehicle costs filed the same year; it can't tell
  which car they were for.

## Home office

A deduction on a person's own return, worked out from the year's profit. It is never
booked; `HomeOffice` holds what was used and what the home cost, one row a calendar year
(and partner), and `homeOfficeDeduction(db, year)` works it out when asked. A tax report
reads that: the figure comes on top of what the books say.

- **Whose it is** (`basis`) follows the business type. Form 1040's Schedule C: the owner's,
  line 30. Form 1065: each partner's, on their own Schedule E, so each has a row and the
  limit is their own income from the partnership, which they type. A corporation or a
  nonprofit can't take it: nothing is computed, and the page explains paying the person
  back under an accountable plan (Publication 463). With no type set, it asks for one.
  Each row keeps the basis it was saved under, so a company that becomes a corporation
  still has the years before.
- **Simplified**: $5 a square foot, at most 300, for the months with 15 days' use or more,
  over 12 (Publication 587). What is over the limit is lost.
- **Actual costs**: the home's costs by the office's share of the floor area, and the
  office's own whole. For part of a year, only the costs of that part are typed, as the
  publication has it. What is over the limit carries to the next year on actual costs; a
  simplified year in between leaves it waiting, and the next year's form is offered it.
- **The limit** is the profit without this deduction: the books' for the calendar year, less
  mileage nobody has booked and gains on equipment sold (Form 4797's, not Schedule C's),
  with what Schedule C doesn't deduct counted back in: half of
  meals, gifts to charity, and what is marked not deductible. A report that has worked out the line itself passes its own
  `profitCents`. For someone who itemizes, the office's share of mortgage interest and
  property tax is deducted first and outside the limit; for anyone else it is inside.
- **Not here**: depreciation of the home, daycare, and two homes in one year. The page says
  that depreciation isn't counted.
