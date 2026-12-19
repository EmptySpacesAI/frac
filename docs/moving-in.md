# Moving in from QuickBooks or GnuCash

An owner can bring a company's accounts and whole history over from QuickBooks
Online, QuickBooks Desktop or GnuCash: **Chart of accounts → Import your books**,
then pick where the books are coming from. All three are read into the same
shape and written the same way; most of this page is about that, in QuickBooks
Online's terms. [QuickBooks Desktop](#quickbooks-desktop) and
[GnuCash](#gnucash) say what differs.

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
- **Safe to repeat.** Each entry gets a reference made from what it says
  (`qbo:` and a hash). Importing the same Journal again, or a longer one that
  overlaps, adds only what is new, and plans accounts only for that: one
  renamed or archived since its entries came in is not made again.
- **One at a time.** A write holds the company's sync lease, as a statement
  import does: beside a sync or another import it is refused, not run twice.
- **Closed books stay closed.** A Journal with anything new dated inside a
  closed period is refused. Entries already imported don't count, so a longer
  Journal still adds what comes after the close.
- **Size.** 20 MB a file and 60,000 lines an import; past that, export a year
  at a time and import each.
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

`pnpm run verify:movein` covers both.

## What the reader assumes

The report layouts were taken from QuickBooks' own report PDFs and Intuit's help
pages (2026-12-19); no real export file is public. So `lib/quickbooks.ts` reads
nothing by position: it finds the header row wherever it sits, knows each column
by every name it has gone by, and takes amounts and dates as text or as a
spreadsheet stores them. `lib/xlsx.ts` reads the .xlsx with no dependency.
`pnpm run verify:quickbooks` holds all of it to fixtures in that layout. If a
real export is refused, its header row is the thing to add to `JOURNAL_COLUMNS`
or `ACCOUNT_COLUMNS`.
