# Receipts

**Receipts** in the sidebar, or the camera at the top of the screen on a phone, is for a
receipt you have in your hand before the bank has sent the charge. Take its photo; type the
total and the date if you like; pick the transaction it belongs to, now or when it arrives.
There is no app to install: it is the phone's own camera, opened by a web page.
`lib/receipts.ts` has the rules.

To put a photo straight onto a transaction that is already here, use the paperclip on its
row in Transactions. Both ends are the same: an ordinary attached file
([Paperwork](bookkeeping.md#paperwork)).

## What is suggested

Nothing reads the photo. Suggestions come from the total and the date you typed, alone:

1. The same amount, from three days before the date to ten days after, nearest first.
2. Up to 30% more in those days, money out only: what a restaurant charged with the tip on.
3. The same amount on any other day.

A transaction that already has a file comes after one that doesn't. With a date and no
total, it is what happened around that day; with neither, the latest spending with no file.
Or find one by name or amount. In the list, **Likely match** means there is a transaction of
the first kind with no file yet. Nothing is attached until someone picks it.

## What is kept

- **PDF, PNG, JPEG or WebP, up to 10 MB**, checked by the file's own first bytes, like any
  attached file. A bigger photo is made smaller in the browser before it is sent.
- **An iPhone's HEIC photos.** Taken or picked on the iPhone, one arrives as a JPEG: the page
  asks for no HEIC, so the phone converts it. From a computer, Safari converts it; another
  browser can't read it, and the upload is refused with what to do instead.
- The same photo sent twice is one receipt.
- Waiting receipts count towards the company's 2 GB, and are in the nightly backup. They are
  not in the year-end package, which takes files from transactions and bills.
- A receipt can be attached to a transaction in a closed period: it changes no number. One
  that is still waiting can always be deleted.

A waiting receipt is in `Receipt`, under row-level security like the ledger. Attached, it
becomes a `Document` and its row there goes, in one database transaction.

`pnpm run verify:receipts` checks all of this.
