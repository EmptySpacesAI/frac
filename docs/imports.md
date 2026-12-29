# Importing sales and payroll from other tools

A card payment reaches the bank as a payout: the fees are already gone, and the
sales tax and tips are mixed in. Booked from the bank alone, sales are too low,
the fees are invisible and tax owed to the state reads as income. A payroll
leaves the bank as one withdrawal, or three, with wages, taxes and benefits in
it. **Imports** takes the file the sales, invoicing or payroll tool exports and
books each part where it belongs.

Pick the tool, pick its file (CSV or .xlsx), look at what would be booked, then
import. Nothing is written before that.

## What is booked for sales

One journal entry a row (`lib/tools/read.ts` plans it, `lib/tools/write.ts`
books it):

| Part | Account |
|---|---|
| Sales | `4000`, or the income account you pick |
| Shipping charged | A shipping income account if the chart has one, otherwise with the sales |
| Refunds and discounts | Returns & Discounts (`4050`) |
| Sales tax | Sales Tax Payable (`2100`). Owed, not income |
| Tips | Tips Payable (`2110`). Owed, not income |
| Gift cards sold | Gift Cards Outstanding (`2120`), until they are spent |
| Fees | A merchant or processing fees account if there is one, otherwise `5900` |
| Taken in cash or by check | Cash on Hand (`1080`) |
| Net | The tool's own clearing account, "Square Clearing" (`1210`–`1299`) |

An account the chart already has for a part is used, whatever its code; one is
added only for a part the file has (`lib/tools/accounts.ts`). The clearing
account is a current asset and not a bank: it holds what the tool owes the
company until its payout arrives.

Rows that aren't sales are left out and listed: payouts and transfers (the bank
brings those), failed and unpaid rows, rows with no date paid.

## What is booked for a payroll

A payroll file has a row for each employee. `lib/tools/payroll.ts` adds them up
into one entry for each pay date; no name is kept.

| Part | Account |
|---|---|
| Gross pay | Payroll (`5200`), or the expense account you pick |
| Tips inside gross pay | Tips Payable, if the chart has it: they were owed already. Otherwise with the wages |
| Reimbursements | Employee Reimbursements (`5230`) |
| Employer taxes | Payroll Taxes (`5220`) |
| Employer benefits | Employee Benefits (`6170`) |
| Taxes withheld, and the employer's | Payroll Taxes Payable (`2210`) |
| Deductions, and the employer's benefits | Payroll Deductions Payable (`2220`) |
| Net pay | The tool's own clearing account, "Gusto Clearing" (`2230`–`2299`), a liability |

The withdrawal for net pay then pays off the clearing account, and the one for
taxes pays off Payroll Taxes Payable, once they are filed there (below).

Every row must come to its own net pay: gross, less taxes withheld and
deductions, plus reimbursements. When the file has a total cost, the employer's
taxes and benefits are checked against it. A file with no pay date in it asks
for one.

Gusto's Payroll journal is the one payroll export that is known: several
payrolls in one file are read together, and one entry is booked for each. ADP,
Paychex and OnPay reports are laid out by each company, so their columns are
picked by hand. Any report works that has a row for each employee with gross and
net pay. Totals and subtotals in it are left out and listed.

## Against the bank

The categorizer files a processor's deposit as income and a payroll company's
withdrawal as wages, which is right until the sales or the payroll behind it are
imported too. Then they are counted twice, and the Imports page says so, with
the amount (`lib/tools/deposits.ts`). It lists the tool's bank transactions
around the imported days that are still filed as income or an expense, and moves
the ones you pick: a deposit to the tool's clearing account, a payroll's
withdrawal to its clearing account or to Payroll Taxes Payable.

- Moving one teaches the usual rule, so the tool's next deposits go to clearing
  on their own. Its sales then count when its file is imported, not when the
  bank is paid. No rule is taught while another transaction under the same name
  is still uncategorized, since the rule would move that one too, or when the
  bank gives something else the same name: net pay and taxes, a contractor, a
  loan.
- A deposit with no imported day as far behind it as the tool takes to pay out
  (one to four days for a card reader, up to twelve for an invoicing tool, two
  to three weeks for Amazon) is listed but not picked: it most likely pays out
  sales that weren't imported, and nothing else books those.
- A withdrawal counts as taxes if the bank says "tax", or if it is for exactly
  the taxes of an imported payroll, and one that says "401k" or "benefits" goes
  to Payroll Deductions Payable. One that says "fee" or "contractor" is a cost
  of its own and isn't listed. One you filed to something other than pay is
  listed but not picked, unless its amount is an imported one.
- When everything imported from a tool is removed, its rules go too, and its
  next deposits are income again. A rule onto Payroll Taxes Payable or Payroll
  Deductions Payable that doesn't have the tool's name may be your own: it is
  named, and left for you to forget.
- Transactions in a closed period and split ones are listed and counted, and
  can't be moved here.
- If your bank writes something else than the tool's name ("BANKCARD DEP" for
  Clover), search for what it writes.

What is left on a clearing account is on the page too. Above zero, it hasn't
reached the bank or isn't matched yet. Below zero, the bank has moved more than
was imported: there is a file still to import.

## Which column is which

Some tools' own exports are known by their headings (`lib/tools/presets.ts`),
and are read without picking anything. Only an export whose headings come from
the vendor's own reference, or from real files, is on that list:

| Tool | The export that is known |
|---|---|
| Square | Transactions CSV |
| Clover | Payments export. It has no fees in it |
| Toast | `PaymentDetails.csv` from the data export, and the Payments report. It has no sales tax column, and no American Express fees |
| Shopify | Shopify Payments, the transactions behind the payouts. It has no sales tax column |
| Stripe | Balance change from activity, itemized. It has no sales tax column |
| PayPal | Activity download with the default columns |
| Venmo | Monthly statement. It has no net to check against |
| Amazon | Date range report, transactions |
| Etsy | Monthly statement |
| Jobber | Invoices report. It has no processing fees |
| FreshBooks | Invoice Details export. It has no processing fees |

Housecall Pro, ServiceTitan and HoneyBook publish no headings, or let you choose
the columns, so theirs are picked by hand. So is any other file from the tools
above. The columns are guessed from their headings, and the screen shows every
one to check and change. What is picked is remembered in the browser for the
next file with the same headings.

What a known export can't say is written above the Import button: sales tax that
stays inside Sales, fees that only the bank shows. In a PayPal or Venmo file,
money you spent from the balance is left out; book it by hand from the clearing
account.

Files differ on whether a fee is written `0.59` or `-0.59`, and on whether the
sales figure already has the tax in it. When the file has a net, that is worked
out: the reading under which every row adds up is the right one. When it has
none, the screen asks.

## What is refused

Nothing is imported, and the rows are named, by the row a spreadsheet shows
them on (lines above the headings and blank rows counted; Gusto's payroll
journal, which is laid out again from its sections, counts from its first
row of figures), when:

- a row's parts don't add up to the file's own net;
- a row isn't in US dollars;
- a row doesn't line up with the headings (a quote never closed, a comma inside
  a name);
- an amount or a date can't be read, or the dates are day first on some rows and
  month first on others;
- a type or status isn't one Frac knows and you haven't said what it is;
- the transaction numbers were rounded by a spreadsheet (`1.9044E+18`);
- a row is dated ahead, or inside a closed period and not imported already.

## Importing again

Files can overlap. An entry's `clientReference` is
`tool:<tool>:<which columns told the rows apart>:<which row>:<what was booked>`:
a row already there is skipped. A file read by another date or number column
than the one those days were imported with is refused. A row
that was imported with other figures (a tip added later, a refund written onto
the sale), or with the same ones on a day up to a month away (a paid date
corrected), is refused rather than booked twice. The month is looked for
either side of the file's own days too, so an invoice paid in January, corrected
to February and exported for February alone is still caught. Nothing in a
file tells that from a second payment of the same amount under the same number
a few weeks later, so that is refused too, and one file covering both days
imports both. Remove the days it names under
"Imported so far", then import the file again. Removing deletes only what an
import made, only outside the closed period, and leaves an entry that has been
reversed.

A file can hold 20,000 rows and be 10 MB; past that, export a shorter period at
a time. An import, a removal or a move against the bank that takes longer than
40 seconds carries on after the screen is told so, and Activity records how it
ended: what was imported, or why it stopped.

A pay date is one entry. If it was imported before with other figures, because a
payroll was corrected or a second one ran the same day, it is refused: remove
that day and import one file with every payroll of it.

`pnpm run verify:tools` covers all of it, on made-up files.
