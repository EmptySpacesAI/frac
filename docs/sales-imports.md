# Importing sales from other tools

A card payment reaches the bank as a payout: the fees are already gone, and the
sales tax and tips are mixed in. Booked from the bank alone, sales are too low,
the fees are invisible and tax owed to the state reads as income. **Import
sales** takes the file a sales or invoicing tool exports and books each part
where it belongs.

Pick the tool, pick its file (CSV or .xlsx), look at what would be booked, then
import. Nothing is written before that.

## What is booked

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

## Which column is which

Some tools' own exports are known by their headings (`lib/tools/presets.ts`),
and are read without picking anything. Only an export whose headings come from
the vendor's own reference, or from real files, is on that list:

| Tool | The export that is known |
|---|---|
| Square | Transactions CSV |
| Clover | Payments export. It has no fees in it |
| Toast | `PaymentDetails.csv` from the data export, and the Payments report. It has no sales tax column |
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

Nothing is imported, and the rows are named, when:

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
the sale) is refused rather than booked twice. Remove the days it names under
"Imported so far", then import the file again. Removing deletes only what an
import made, only outside the closed period, and leaves an entry that has been
reversed.

A file can hold 20,000 rows and be 10 MB; past that, export a shorter period at
a time.

`pnpm run verify:tools` covers all of it, on made-up files.
