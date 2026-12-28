# Moving in from other books

An owner or an accountant can bring a company's accounts and whole history over from QuickBooks
Online, QuickBooks Desktop, Xero, Wave or GnuCash: **Chart of accounts → Import
your books**, then pick where the books are coming from. All of them are read
into the same shape and written the same way; most of this page is about that,
in QuickBooks Online's terms. [QuickBooks Desktop](#quickbooks-desktop),
[Xero](#xero), [Wave](#wave) and [GnuCash](#gnucash) say what differs.

From QuickBooks Online it takes two reports, each exported to Excel (.xlsx) or
CSV as it is:

- **Journal** (Reports → search "Journal"), with the period set to All Dates.
  Every transaction with its debit and credit lines.
- **Account List** (Reports → search "Account List"). What type each account is.
  It can be left out when every account the new entries use is already on the
  chart under the same name.

"Check the files" reads them and shows what would happen: how many entries, over
which dates, how many accounts would be added, and the Journal's total debits,
which is the figure on the last line of QuickBooks' own report. "Import" then
writes it.

## What is written

- **Accounts** (`lib/quickbooks.ts → planQboImport`). An account already on the
  chart under the same name and of the same kind is used; QuickBooks' Retained
  Earnings, Opening Balance Equity and Uncategorized accounts are the ones every
  company here has. Any other account is added with a free code in its kind's
  range, under its full QuickBooks name (`Automobile: Fuel`; one past 80
  characters loses its outermost parents, not its end):

  | QuickBooks type | Here | Codes |
  |---|---|---|
  | Bank | Asset, a bank account | 1100–1199 |
  | Accounts receivable, Other Current Assets | Asset | 1300–1499 |
  | Fixed Assets, Other Assets | Asset | 1500–1999 |
  | Credit Card | Liability, a card | 2030–2099 |
  | Accounts payable, Other Current Liabilities | Liability | 2100–2499 |
  | Long Term Liabilities | Liability, long-term | 2500–2599 |
  | Equity | Equity | 3000–3899 |
  | Income | Income, sales revenue | 4000–4099 |
  | Other Income | Income, not sales | 4200–4899 |
  | Cost of Goods Sold | Expense | 6000–6099 |
  | Expenses, Other Expense | Expense | 5000–6899 |

  QuickBooks' own account number is kept when it is four digits, free, and
  means the same here: the right first digit, a card only in 2000–2099, a
  long-term liability only in 2500–2599 and no other liability in either, a
  bank or current asset below 1500, a fixed asset from 1500 up, sales in
  4000–4099 and other income outside it. The figures read those ranges
  (`lib/accounts.ts`): runway takes the cards off cash, and only 4000–4099 is
  revenue. New income and expense accounts have no tax
  line; set it on the Chart of accounts.
- **Entries** (`lib/quickbooksImport.ts`). One journal entry per QuickBooks
  transaction, with its date, QuickBooks' lines and their memos, and a memo of
  what it was (`Invoice #1021 Amy's Bird Sanctuary`). They are entries, not bank
  rows: no feed row stands behind them and nothing is re-categorised. Invoices
  and bills come over as QuickBooks had them, so the imported years carry
  receivables and payables even though new activity here is cash basis.

## Rules

- **All or nothing per file.** A Journal with a line that can't be read, an
  entry that doesn't balance, or lines that don't add up to its own TOTAL (the
  Debit column as printed, negatives included; a TOTAL the spreadsheet left
  empty or 0 is not held against it) is refused whole, naming the rows. So is
  one with a transaction dated in the future: end the report today. Once it is read, entries are written a
  hundred at a time: if that stops partway (the database, a close), the answer
  says how many landed, and importing the same files again brings in the rest.
- **Safe to repeat, as long as the old books haven't changed.** Each entry
  gets a reference made from everything it says (`qbo:` and a hash of its
  date, type, number, name and lines). Importing the same Journal again, a
  longer one that overlaps, or the same files after an import that stopped
  partway adds only what is new, and plans accounts only for that: one renamed
  or archived since its entries came in is not made again.
- **A ledger that changed since is refused.** An entry corrected in the old
  books after it was imported (an amount, an account or a customer renamed), or
  the same report exported with other columns, has another reference and reads
  as new: imported, it would stand beside the entry it replaced. So when the
  books hold moved-in entries for the file's days that the file no longer has
  as they were, and the file has entries of its own to add, nothing is
  imported and the entries are named
  (`lib/quickbooks.ts → changedSince`). Reverse the named entries in the
  Journal here, then import again: the corrected ones come in. A file with
  nothing new in it is never refused for this, and entries outside the file's
  first and last day are not looked at.
- **Long account names.** A name past the chart's 80 characters is shortened,
  keeping its end. Two that would shorten to the same name are refused by
  name rather than made one account.
- **One at a time.** A write holds the company's sync lease, as a statement
  import does: beside a sync or another import it is refused, not run twice.
- **Closed books stay closed.** A Journal with anything new dated inside a
  closed period is refused. Entries already imported don't count, so a longer
  Journal still adds what comes after the close.
- **Size.** 20 MB a file and 60,000 lines an import; past that, export a year
  at a time and import each. An .iif is read to 400,000 lines and 200 columns
  a row. An import that outlasts 40 seconds carries on after the dialog is
  told so, and Activity records how it ended, a refusal included.
- **Banks connected afterwards.** A SimpleFIN bank linked to an imported
  account, and Mercury on `1070`, carry on from the day after the last imported
  entry on that account, as they do after a statement
  (`lib/syncMercury.ts → statementsThrough`). The Brex, Meow, Wise and Ramp
  feeds pull their whole history onto their own accounts, which an import never
  uses: connecting one whose account was also in QuickBooks would hold that
  history twice, on two accounts.

## QuickBooks Desktop

Two files:

- **Journal** (Reports → Accountant & Taxes → Journal), dates set to All,
  exported to Excel or CSV. It is read by the same reader as Online's: Desktop's
  column names (Type, Date, Num, Name, Memo, Account, Debit, Credit) are among
  the ones it knows. With account numbers switched on, Desktop prints them
  before each level of an account's name (`65100 · Utilities:65110 · Water`);
  they are dropped, since the .iif names the account without them.
- **Chart of accounts** as Desktop exports its lists: File → Utilities → Export →
  Lists to IIF Files, with Chart of Accounts ticked. `lib/iif.ts` reads the
  `ACCNT` rows; Intuit's type keywords map onto the table above (`BANK`, `AR`,
  `OCASSET`, `FIXASSET`, `OASSET`, `AP`, `CCARD`, `OCLIAB`, `LTLIAB`, `EQUITY`,
  `INC`, `EXINC`, `COGS`, `EXP`, `EXEXP`). `NONPOSTING` accounts (estimates,
  purchase orders) are left out.

Desktop does not export transactions as IIF, only lists. An .iif that does carry
`TRNS`/`SPL` rows was written by another program for QuickBooks to import; put in
the Journal's place it is read too (debits positive, credits negative; estimates
and purchase orders skipped), with the accounts it declares.

The IIF reader was checked against Intuit's IIF Import Kit (the list file and
every transaction example in it). Desktop's Journal report as a spreadsheet has
**not** been checked against a real export: none is public.

## Xero

Two files:

- **Journal Report** (Accounting → Reports → Journal Report), with dates that
  cover everything, exported to Excel. `lib/xero.ts` reads each journal from its
  `ID 12 …` heading, or from the Journal ID column where that is filled. The
  report's totals are skipped: in Xero's .xlsx they are formulas it never
  computed, so they read as 0. A journal that doesn't balance refuses the file.
- **Chart of accounts** (Accounting → Chart of accounts → Export), for each
  account's type. It can be left out once every account is on the chart here.

Xero's account codes are usually three digits, so accounts get codes of their own
here; a four-digit code is kept on the same terms as QuickBooks'. Slashed dates
read the way the whole file says, and a file that says both is refused.

- Xero keeps a credit card as a bank account and its chart doesn't tell the two
  apart, so a card left as `Bank` comes in as cash, and an account's type can't be
  changed afterwards. Change its Type to `Credit Card` in the chart file before
  importing; the dialog says so.
- Nothing in the files is read for the organisation's currency. Only one kept in US
  dollars should be imported; the dialog says so.

Not checked against a real company's export. The Journal Report's columns are as
published from exports of Xero's demo company; the chart's are those of Xero's
own import template. How Xero names the type of its few system accounts (sales
tax, rounding, tracking transfers) is the least certain part: a type this version
doesn't know is named in the answer, never guessed.

## Wave

One file: Settings → Data Export → **Export all transactions as CSV**. Wave emails
a .zip; `lib/wave.ts` reads the `accounting.csv` in it, or that file alone. Each
row is one line of a transaction with the account's kind beside it, so there is
no second file, and it always holds the whole history.

- Amounts come from the two-column debit and credit, not the signed one.
- Wave can keep two accounts of one name and different types. They come in as
  two, with the type after the name. If the second was added after a first
  import, what is already in stays on the account it is on; newer entries go to
  the two named with their type.
- A CSV opened and saved in a spreadsheet is refused: it rounds Wave's 19-digit
  transaction IDs, and different transactions would run together.
- A ledger that unpacks to more than 24 MB is refused.
- The file doesn't say what currency the business is kept in. Frac's books are in
  US dollars, so only a business kept in US dollars should be imported; the dialog
  says so.
- Receipts are a separate Wave export and don't come over.

The columns are as published by people who read their own exports (October 2026).
Wave's type names for bills, sales tax and foreign currency come from its list of
account types, not from a file that had them.

## GnuCash

One file: the book GnuCash saves (usually `.gnucash`), compressed or not. It
holds the account tree and every transaction, so there is no second file.
`lib/gnucash.ts` reads it:

- An account is named by its place in the tree (`Assets:Checking One`). Types
  map as: `BANK` and `CASH` a bank account; `ASSET`, `STOCK`, `MUTUAL` and
  `RECEIVABLE` a current asset; `CREDIT` a card; `LIABILITY` and `PAYABLE` a
  liability; `EQUITY` and `TRADING` equity; `INCOME` income; `EXPENSE` expense.
  GnuCash has no long-term or fixed-asset type, so re-code those on the Chart of
  accounts afterwards. Only accounts a transaction uses are added. The two
  GnuCash makes for itself, `Imbalance-USD` and `Orphan-USD`, it types `BANK`;
  they come in as current assets, not cash.
- A transaction's splits become the entry's lines, at each split's value (for a
  stock or fund, what was paid, not the share count), on the day the book wrote.
- Scheduled transactions' templates are not the books and are skipped.
- The entries GnuCash's Tools → Close Book writes (marked `book_closing`) are
  skipped: the statements here close every year themselves, and bringing those
  in would leave each closed year's profit and loss at zero. Read from
  GnuCash's source, not checked against a real closed book.

Refused whole: a book saved as a database (SQLite; save it as XML from File →
Save As); one that unpacks to more than 64 MB; a book with any transaction in a currency other than US dollars; a
transaction that doesn't balance (GnuCash's Check & Repair mends those) or whose
amount isn't whole cents; a transaction dated in the future. There is no way to
import a GnuCash book a year at a time, so one past 60,000 lines can't come in
yet.

Checked against GnuCash's own example and test books (XML) from its repository.

`pnpm run verify:movein` covers these four.

## What the reader assumes

The report layouts were taken from QuickBooks' own report PDFs and Intuit's help
pages (2026-12-19); no real export file is public. So `lib/quickbooks.ts` reads
nothing by position: it finds the header row wherever it sits, knows each column
by every name it has gone by, and takes amounts and dates as text or as a
spreadsheet stores them. `lib/xlsx.ts` reads the .xlsx with no dependency.
`pnpm run verify:quickbooks` holds all of it to fixtures in that layout. If a
real export is refused, its header row is the thing to add to `JOURNAL_COLUMNS`
or `ACCOUNT_COLUMNS`.

A workbook with several sheets is read from the first sheet that has the
report's header row, in the workbook's own order (up to 20 sheets); with none,
the first sheet is read and refused in the usual words. A workbook kept in the
1904 date system (an old Excel for Mac setting) is refused, as its date cells
would read four years early: save it as CSV. Rows are named by the row a
spreadsheet shows them on, blank rows counted.

## A statement onto a moved-in bank

The moved-in entries on a bank account are its history as the old books had
it, with no bank row behind them, so nothing says which statement row is which
of them. A statement imported onto that account therefore leaves out, and
counts, every row dated on or before the last moved-in entry there that hasn't
been reversed (`lib/csvImport.ts → movedInThrough`), as a feed connected
afterwards does. Rows after that day come in.
