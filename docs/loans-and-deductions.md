# Loans, equipment, mileage and the home office

Four registers a person keeps, in the sidebar's **Loans & deductions**. Loans and
equipment book to the ledger; mileage books when asked; the home office only works out
a figure. They hold what the bank feeds can't say: a loan's rate, the life of a van, a
trip's purpose. Nothing here is tax advice, and the pages say what they leave out.

| | Page | Rules | Checked by |
|---|---|---|---|
| Loans | `app/(app)/loans` | `lib/loanMath.ts`, `lib/loans.ts` | `pnpm run verify:loans` |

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
  Transactions, or a journal entry against the loan, simply counts. Reversed entries,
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
  after them come out right.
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
