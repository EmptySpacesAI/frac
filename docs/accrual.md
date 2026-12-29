# Cash and accrual

Frac keeps **cash books**: income counts the day the money arrives and a cost the day it
leaves. That is what most small companies file on, and every entry in the journal is one of
those.

**Accrual** answers a different question: what was earned and owed, whatever has been paid.
The Profit & loss, Balance sheet and Trial balance have a **Cash / Accrual** switch. Cash is
the default.

## No second set of books

The accrual view is worked out when you look at it, from the [invoices](invoices.md) and
[bills](bills.md), on top of the cash books (`lib/accrual.ts`). It books no entries, so
nothing needs reversing at the end of a month and the cash figures can't move. What it adds:

| When | What accrual counts |
|---|---|
| An invoice's date | Its income and sales tax, and a receivable for the total |
| A customer pays it | The receivable goes down. The deposit isn't counted as income again |
| A bill's date | Its cost (or what it bought), and a payable for the total |
| You pay it | The payable goes down. The payment isn't counted as a cost again |
| Money comes before its invoice | It is owed to the customer until the invoice's date |
| Money goes before its bill | It is prepaid until the bill's date |
| A matched payment is later reversed | It was paid until that day, and is owed again from it |
| It is paid by a payout on a [tool's clearing account](imports.md) | The imported sale is the income. The invoice's own comes off the day the payout arrives, so until then both count |

Each is put on two accounts at once, so an accrual statement balances whatever the
documents say. The four rows only accrual has (Receivable on invoices, Payable on bills,
Customer prepayments, Prepaid bills) have no code: they aren't in your chart of accounts.

Anything with no invoice or bill reads the same on both: a card charge for lunch is a cost
on its own day either way. So accrual is as complete as your invoices and bills are. **Match
the payments**, above all: an unmatched deposit is counted as income beside the invoice it paid.

The switch holds across the P&L's **By month** and **Compare** views, its CSV and its PDF.
An accrual file has "accrual" in its name, and an accrual PDF says so on every page.

## What stays cash

Year-end and the PDF package a lender gets, the tax report, 1099s, budgets, cash flow, runway, the general ledger, the journal and every
account's own page. In the accrual trial balance an account doesn't link to its ledger,
which wouldn't end on the same figure.

Closed books hold for both. An invoice or a bill dated in a closed period can't be added,
changed or deleted, and voiding one there takes it off the day you void it. A payment that
bounced stays on it, since the closed months had it as paid. A payment dated in a closed
period can't be matched to an invoice or a bill, or taken off one: it would change no cash
figure, but it would move the accrual figures of days that are closed.

An assistant asks for it with `basis: "accrual"` on `get_profit_and_loss`,
`get_balance_sheet` and `get_trial_balance` ([AI access](mcp.md)).

## Tests

`pnpm run verify:accrual`: figures worked by hand for each row of the table, then companies
filled at random, where accrual must balance on every day, the receivable and payable must
equal what is owed on the invoices and bills, and the cash books must not have moved.
