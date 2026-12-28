<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/frac-logo-on-dark.svg">
    <img src="public/brand/frac-logo.svg" alt="Frac" height="56">
  </picture>
</p>

<h1 align="center">Your books. On autopilot.</h1>

<p align="center">
  Free, open-source bookkeeping for small businesses.<br>
  Import transactions, categorize expenses and prepare financial reports.
</p>

<p align="center">
  <a href="https://my.usefrac.app/login?mode=sign-up"><b>Start free →</b></a>
  &nbsp;·&nbsp; <a href="https://my.usefrac.app/demo">See a demo company</a>
  &nbsp;·&nbsp; <a href="https://emptyspaces.ai/frac">Website</a>
  &nbsp;·&nbsp; <a href="docs/quickstart.md">Run it yourself</a>
  &nbsp;·&nbsp; <a href="docs/README.md">Docs</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview-light.png" alt="Frac's Overview for a sample company: $913,927 cash on hand, 18.8 months of runway, this month's burn, revenue, and income against expense by month">
</picture>

<p align="center"><sub>Frac's first screen, with a sample company's numbers.</sub></p>

## Accounting for people who'd rather be building

You shouldn't have to choose between a spreadsheet you never update and software made for
your accountant. Frac does the bookkeeping in the background and tells you what you opened
it to find out.

- **It's free.** Every feature, every bank feed and every report. No card, no seats, no
  trial that runs out.
- **It keeps itself.** Transactions arrive twice a day and get filed for you.
- **It fits your business.** Say whether you are a sole proprietor, an LLC, a partnership, an S corp or a C corp, and what you do, and Frac sets up the right accounts with a tax line on each.
- **Your AI can do the work.** Claude, ChatGPT and Cursor can read your books and help keep
  them.
- **It's open source.** Read the code, run your own copy, make it yours.

## Connect your bank. Frac files the rest.

Frac pulls in transactions from **Mercury, Brex, Ramp, Meow and Wise**. Bank somewhere
else? Connect it through **SimpleFIN Bridge** (you pay SimpleFIN about $15 a year; Frac
charges nothing), or import the file your bank lets you download: QuickBooks (.qbo),
Quicken (.qfx), OFX or CSV.

**Coming from QuickBooks, Xero, Wave or GnuCash?** Frac brings over your accounts and
every transaction, with the same debits and credits: two exported files from QuickBooks
or Xero, the one file Wave emails you, or your GnuCash book as it is.

It already knows the vendors businesses pay, so AWS, Gusto, GitHub and the rest are filed
the moment they land. Someone new waits for you. Pick a category once, and Frac remembers
it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/transactions-dark.png">
  <img src="docs/images/transactions-light.png" alt="Frac's Transactions page: Gusto filed as Payroll, Figma as Software & SaaS and Stripe as Subscription Revenue, each with the rule that decided it, and two transactions waiting for a category">
</picture>

It's all done by rules, not by a model guessing. The same transaction gets the same category
every time, and Frac shows you why.

## Ask your books anything

Frac gives the AI assistant you already use more than 40 accounting tools, so it can do the
bookkeeping with you.

> **You:** What's our runway?
>
> **Your assistant:** 18.8 months. You have $913,927 in cash and spent $48,497 in November,
> so it lasts until July 2028.
>
> **You:** Anything I need to deal with?
>
> **Your assistant:** Two transactions need a category: $2,800 to Quince Studio and check
> 1043 for $450. Is Quince Studio a contractor?
>
> **You:** Yes.
>
> **Your assistant:** Done. Frac will file the next one by itself.

Add `https://my.usefrac.app/api/mcp` to Claude, ChatGPT or Cursor as a custom connector or MCP
server. In Claude Code, it's one line:

```bash
claude mcp add --transport http frac https://my.usefrac.app/api/mcp
```

You choose the company, and whether your assistant can only read or also make changes. The
only AI that sees your books is the one you connect, unless you turn on Frac's own [AI
help](docs/ai.md): a chat inside the app that answers from your books, and a suggested
category for payees no rule knows. It can't change anything.

Programs have a door too: [a REST API](docs/api.md) with the same read-only or read-and-write
tokens, so a shop can book its own sales.

## Ready when someone asks for the numbers

Your investors, your co-founder and your tax preparer all want something different, and it's
all here:

- **Profit and loss, balance sheet, cash flow, trial balance and general ledger**, each one
  exportable to CSV.
- **A year-end package** for your tax preparer, with the receipts, in one download.
- **Receipts by phone.** Photograph one at the counter; it waits until its charge arrives, and you attach it with a tap. [How](docs/receipts.md)
- **Any fiscal year.** Pick the month your year starts; reports, YTD and the year-end close follow it.
- **Real double-entry books** underneath, so the numbers add up and stay that way once you
  close the year.
- **Room for your team.** Bring in a partner or a bookkeeper, let your accountant keep and close the books without touching your team or your bank connections, or give an advisor view-only access.

Frac keeps cash books, with an accrual view, in US dollars. It doesn't process payments,
run payroll, pay bills or file taxes.

## Careful with your money

Frac reads your bank and never moves money. Bank credentials are encrypted before they're
stored, each company's books are walled off by the database itself, and every change is
logged, whether you made it or your assistant did.

**[Start free →](https://my.usefrac.app/login?mode=sign-up)** &nbsp; Sign in with Google or your email.

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/empty-spaces-logo-on-dark.svg">
    <img src="docs/images/empty-spaces-logo.svg" alt="Empty Spaces" height="32">
  </picture>
</p>

<h2 align="center">Frac is made by Empty Spaces</h2>

We built Frac to keep our own startup's books, then opened it up to everyone else's. Our day
job is the next problem you'll have: a pile of vendor bills, and no time to check them.

**Accounts payable, done. $0.99 a bill.** [Empty Spaces](https://emptyspaces.ai) is AI
accounts payable for finance teams:

- **No more keying.** Every invoice that hits your AP inbox is read, keyed in and coded to
  your general ledger.
- **Every bill checked.** Wrong math, duplicates, changed bank details, lookalike senders,
  prices that don't match the purchase order.
- **You stay in charge.** Your team approves, and the bill posts to QuickBooks Online or
  Business Central.

Keeping your own books? Use Frac. Drowning in bills?
**[Meet Empty Spaces →](https://emptyspaces.ai)**

---

<sub>Empty Spaces plans start at $150 a month, billed yearly, plus $0.99 a bill. Questions about Frac:
[m@emptyspaces.ai](mailto:m@emptyspaces.ai). Found a security problem? [Tell us
privately](SECURITY.md). Frac is licensed under [AGPL-3.0](LICENSE): use it, change it and
host it, and share your changes if you offer them to others.</sub>
