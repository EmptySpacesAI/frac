# Bills

**Bills** in the sidebar holds what you owe: who it is from, when it is due, what it was
for, and the bill itself as a PDF or a photo. `lib/bills.ts` has the rules; paying one is
`lib/documentPayments.ts`, the same code that pays an [invoice](invoices.md).

## Beside the books, not in them

In cash books a cost counts on the day it is paid. Adding, changing or deleting a bill
books nothing, and every cash report reads as it would without it.

A bill is paid by pointing it at a **bank or card payment that is already in the books**
(**Match a payment**). That books nothing either, so the cost can't be counted twice. One
payment can pay several bills, and a bill can be paid in parts. If the payment is later
reversed, deleted or matched as a transfer, the bill is owed again and says so.
**File the payment by this bill's lines** moves it to the accounts on the bill; it is
ticked for you when the payment is still uncategorized.

**Record a payment** is for money no connected bank or card will show: cash, or an owner
who paid personally. That one writes a transaction, and taking it off deletes it. It is
refused from a connected bank, or a card whose own feed is connected: its own payment
will arrive.

A line can also bring an item into [stock](inventory.md): say which, and how many.

## The rules

- A line is booked to an expense, or to something it bought that isn't money: equipment,
  stock, a deposit. Sales tax you were charged is part of the cost.
- The same number from the same vendor is refused while the first is still there: a bill
  typed in twice is a bill paid twice.
- A bill can be changed while its day is open, but not below what has been paid. Saving
  one somebody else changed while you had it open is refused: reload first.
- A payment that also paid something else, an owner back for one, can still be filed by
  the bill's lines: only the part that was for the bill is moved.
- With nothing paid on it, it can be deleted. Dated in a closed period it is voided
  instead: it stays listed, and comes off the accrual reports on the day you void it. One
  that was paid early, in a period since closed, by a payment that bounced is voided too.
- Once the books are closed through a day, no bill can be added, changed or deleted on or
  before it, and its file can't be replaced or removed. A first file can still be added.
- Vendors aren't a list to keep. The name is typed on each bill, earlier ones are offered,
  and capitals don't matter.

The file is held to the same limits as a receipt on a transaction
([Paperwork](bookkeeping.md)): a PDF, PNG, JPEG or WebP, 10 MB, told from its own bytes,
and counted in the company's 2 GB. It is served only to the company's own members.

**What you owe** is every unpaid bill by vendor and by how late it is. An assistant reads
the same figures with `list_bills` ([AI access](mcp.md)).

## Tests

`pnpm run verify:bills`: the cash statements before and after, payments shared between
bills, card and founder payments, closed books, files, and a second company.
`verify:rls` covers the tables.
