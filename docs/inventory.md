# Inventory

**Inventory** in the sidebar is for goods you buy to sell. What they cost waits on the
balance sheet until they sell, and becomes a cost (cost of goods sold) on the day they do.
`lib/inventory.ts` has the rules.

An item has a name, a price, and a SKU if you use them. It uses your chart's Inventory
account and its Cost of Goods Sold account; a chart without them gets 1300 and 6000. The
Inventory account is an asset named Inventory, or named just Stock ("Stock on hand"): an
account for shares or money owed, like Stock Subscription Receivable, is never taken for it.

## In and out

| | Stock | What is booked |
|---|---|---|
| **A [bill](bills.md) with the item on a line** | In, on the bill's date, at the line's amount | Nothing: the line is filed to Inventory, and gets there when you pay it |
| **Add stock** | In, at what you say it cost | Moves that cost onto Inventory from wherever the purchase was filed. Nothing, if it was filed to Inventory already |
| **An [invoice](invoices.md) with the item on a line** | Out, on the invoice's date, when you issue it | Its cost, from Inventory to cost of goods sold |
| **Record a sale** | Out | The same, for a sale with no invoice here |
| **Count** | Set to what is there | The difference, at the average cost, to cost of goods sold |

Every entry is in the [journal](bookkeeping.md) and linked from the item's page. **Undo**
there takes a movement and its entry out together; dated in closed books, both are reversed
as of today instead. One that came from an invoice or a bill is undone by changing, voiding
or deleting that. The entry can't be deleted or reversed by itself, or the stock and its
value would part ways.

## What one cost

A moving average: everything in stock costs the same, and a purchase moves the average from
then on. Buy 10 at $1 and 10 at $3, and each costs $2. What goes out costs the average of
what had come in by its date, when you enter it: a purchase entered late doesn't cost
earlier sales again, and a corrected bill changes what is left. The last of an
item takes whatever value is left, so none in stock is worth exactly nothing.

There is never less than none in stock, on any day. A sale, a count or an invoice that
would take more than had come in by its date is refused and says how many it is short. So
is taking back a purchase, or lowering a bill's quantity, once some has been sold or counted.

## With cash books

Frac keeps [cash books](accrual.md), and stock is the one place they hold something before
it is a cost. Three things follow:

- **Goods on a bill you haven't paid** are in stock, but their cost isn't on the cash balance
  sheet yet. Sell them first and Inventory there goes below zero until you pay. The
  Inventory page shows the difference, and the accrual balance sheet has the two equal.
- **A payment filed to another account** leaves the goods out of cash Inventory for good,
  and their cost counted twice once they sell. Matching a payment to a bill with stock on it
  offers to file it by the bill's lines, ticked; the Inventory page names any bill where that
  wasn't done.
- **An invoice with an item on it** books what the item cost on the invoice's date, while
  its income counts when the customer pays. It is the only entry an invoice makes.

[Runway](bookkeeping.md) follows the money: stock counts as spending the day a bank or card
pays for it, and not again when it sells.

Some small companies are allowed to deduct stock when they buy it instead. Ask whoever files
your taxes before you start; if that is you, file purchases to cost of goods sold and leave
Inventory alone.

When the balance sheet and the stock disagree for any other reason the Inventory page says
by how much: something was filed to Inventory that was never added as stock, or the other
way round.

An assistant reads the items with `list_items` ([AI access](mcp.md)).

## Tests

`pnpm run verify:inventory`: the average and the never-below-zero rule over random
purchases and sales, then each row of the table against a database, with the balance sheet
checked to hold what the stock is worth. `verify:rls` covers the tables.
