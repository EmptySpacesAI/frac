# Invoices

**Invoices** in the sidebar holds customers, the invoices you write them, and what they
still owe. `lib/invoices.ts` has the rules, `lib/settlements.ts` what a payment is worth,
`lib/documentMath.ts` the arithmetic the form and the server share.

## Beside the books, not in them

Frac keeps cash books: a sale is income on the day its money arrives. An invoice is a
claim, so writing, issuing, changing or voiding one books nothing, and every cash report
reads exactly as it would without it.

An invoice is paid by pointing it at a **deposit that is already in the books**. That
books nothing either: the deposit was income when the bank sent it, and stays the one
record of the money, so the sale can't be counted twice. One deposit can pay several
invoices and one invoice can take several deposits; no dollar of a deposit is ever
handed out twice. What a payment is worth is worked out every time it is read, from the
deposit as it is now:

- A payout that arrived net of a fee pays the sale before the fee, once the deposit is
  split into the sale and the fee.
- A deposit that is later reversed, deleted or matched as a transfer between your own
  banks stops paying, and the invoice is owed again. The invoice's page says so.
- A payment typed in by hand whose bank row turns up later is merged into it as usual
  (Transactions offers it), and the invoice goes with it.

**File the deposit by this invoice's lines** moves the deposit to the accounts the
invoice was sold under, with the sales tax set apart. It is ticked for you when the
deposit is still uncategorized, or when the invoice has sales tax and the deposit
doesn't. A payout on the clearing account of a tool whose sales are
[imported](imports.md) can pay an invoice, but can't be filed by its lines: the import
has the sale already. When that payout is short because the processor kept its
fee, tick that the rest is the fee: the import has the fee too, so the invoice is paid in
full and nothing is booked. Remove the import, and the invoice owes the fee again.

**Record a payment** is for money no connected bank will show: cash, or a check into an
account Frac doesn't see. It is the one thing on an invoice that does write to the books,
because nothing else will: a transaction filed to what was sold, tax apart. It is refused
into a connected bank, whose own deposit will arrive. Taking such a payment off deletes
its transaction too. Pressed again after an answer that never came, it is sent under the
name it first went under, so the payment is booked once; if you change it in between, the
page is read again first, so you can see whether the first one landed.

## Numbers, changes and closed books

A draft has no number and nobody owes it. Issuing gives it the next one
(**Settings** on the Invoices page: prefix, next number, days to pay, your details, a
note, a payment link, sales tax). An issued invoice can be corrected, but not below what
has been paid, and it can't be deleted: **Void** it, and it keeps its number. One with
payments that still count has to have them taken off first. It keeps the customer's name
and address as they were when it was issued, even if the customer is changed later.

Saving an invoice somebody else changed while you had it open is refused: reload, and
change it from what it says now. A quantity takes a point for its decimals (`2.5`); a
comma only groups thousands, so `2,5` is refused, not read as twenty-five.

Once the books are closed through a day, invoices dated on or before it can't be issued
or changed, and payments in it can't be added or taken off. An invoice from a closed year
can still be paid by a later deposit, and can be voided: it then comes off on the day you
void it, so the closed year's figures don't move.

## Sales tax

One rate per invoice, worked out once on the taxable lines together. What is collected is
owed to the state, not income: it goes to the chart's Sales Tax Payable, made at 2100 if
the chart has none. Frac doesn't look rates up or file returns.

## The customer's link

**Link** makes an address anyone can open without an account: `/i/<token>`, 256 random
bits, one per invoice. It shows that invoice and nothing else of the company's, is kept
out of search engines, is limited to 120 opens per visitor in ten minutes, and is gone
the moment it is taken back (`lib/invoiceLinks.ts`).

The **payment link** is your own page at Stripe, Square, PayPal or your bank. It must be
an `https://` address, and is shown as a button that names the site it opens. Frac
processes no payments and isn't told when one is made: match the deposit when it arrives.

**PDF** on the invoice, and **Download PDF** behind the customer's link, give the same
invoice as a file (`lib/invoicePdf.ts`, drawn with the repo's own writer, `lib/pdf.ts`).

## By email

**Email it** sends the customer the link, if the server has email set up
(`RESEND_API_KEY`, as for [sign-in](sign-in.md)); without it the button isn't there.
Anyone can open an account and type any address, so the email is built to be useless for
spam or phishing (`lib/invoiceEmail.ts`):

- The words are fixed. It gives the amount, the due date, and the number if it is a
  plain one like INV-0012. It repeats nothing the sender wrote: not the company's name, a
  note, a line or the payment link.
- It names the sender by the address they signed in with, the one thing about them that
  is checked, and replies go there.
- Its one link is the invoice's own page. One is made only if the email is going out, and
  taken back if the send fails: an email refused by a limit leaves no link behind.
- 25 a day for a company (UTC's day, kept in the database), 40 for a person, 3 to any one address,
  200 an hour for the whole server.


## Selling from stock

A line can be an item from [Inventory](inventory.md). Issuing the invoice takes it out of
stock and books what it cost, with an entry in the journal; that is the one thing an
invoice puts in the cash books. Changing the quantity, or voiding, puts it right again. An
invoice for more than there is isn't issued.

## Tests

`pnpm run verify:invoices`: the arithmetic on made-up invoices, deposits shared between
invoices, the cash statements before and after, closed books, a second company trying the
first one's links and rows, and the email against a stand-in. `verify:rls` covers the
tables.
