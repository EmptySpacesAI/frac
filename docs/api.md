# The REST API

For a program that keeps or reads a company's books: a shop that books its own sales, a
spreadsheet that pulls the month, a dashboard. An AI assistant is better served by
[MCP](mcp.md), which speaks its language and can do more.

```bash
curl https://my.usefrac.app/api/v1/transactions?uncategorizedOnly=true \
  -H "Authorization: Bearer rbk_…"
```

The [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.1.html) document is at
`GET /api/v1/openapi.json`, needs no token, and is written from the same code that
answers (`lib/api/`), so it is never behind it. Generate a client from that.

## Tokens

An API token is the one MCP takes: **MCP** in the sidebar, name it, *Read only* or
*Read & write*, **Create**. It is shown once. It belongs to one member and reaches one
company, and it can do what that member can and no more: take them off the team, or make
them a viewer, and the next request already knows. Revoke it on the same page.
More in [AI access](mcp.md).

Keep it on a server. Nothing here sends the headers a browser on another site would need,
so a token can't usefully be put in a web page.

## What it can do

Everything is under `/api/v1`.

| | |
|---|---|
| `GET /company` | The company, its fiscal year, the day its books are closed through, and what this token may do |
| `GET /accounts` | The chart of accounts with balances, today's or `asOf` a day |
| `GET /transactions` | Newest first, by `from`, `to`, `search`, `accountCode`, `direction`, `source`, `uncategorizedOnly`, `minAmountCents`, `maxAmountCents` |
| `GET /transactions/{id}` | One, with the entry it is booked as |
| `POST /transactions` | Add money in or out that no connected bank shows |
| `POST /transactions/{id}/categorize` | Say what one was for |
| `GET /journal-entries` | Newest first, by `from`, `to`, `search`, `manualOnly` |
| `GET /journal-entries/{id}` | One |
| `POST /journal-entries` | Write one |
| `GET /reports/profit-and-loss` | For `from` to `to`, or the fiscal year to date; `basis=accrual` for accrual |
| `GET /reports/balance-sheet` | At the end of `asOf`, or today; `basis` too |
| `GET /reports/trial-balance` | The same |
| `GET /reports/cash-flow` | For `from` to `to`, or the fiscal year to date |
| `GET /invoices` | Newest first, by `status` (`owed` is everything not paid in full) and `customerId` |
| `GET /invoices/{id}` | One, with its lines and payments |
| `GET /bills` | Newest first, by `status` and `vendor` |
| `GET /bills/{id}` | One, with its lines and payments |
| `GET /customers` | By name, by `search` |

**Not here, on purpose:** taxpayer numbers, bank credentials, the files attached to
transactions, the team, and the notes and letterhead of an invoice, which are free text
where people type bank details and tax numbers. Writing invoices, closing the books and
everything else that changes them is in the app, or in MCP.

## How things are written

- **Amounts** are whole US cents, as integers, in a field whose name ends in `Cents`:
  `"amountCents": 1250` is $12.50. A transaction's is always positive, and `direction`
  says which way. A statement's can be below zero.
- **Dates** are `YYYY-MM-DD`, and are the company's: "today" is today where it is.
- **Accounts** go by their four-digit code, as they do on every page.
- **Names** that aren't known are refused, not ignored, in the query and in the body: a
  misspelled filter would otherwise answer with everything.
- Descriptions, memos and names come from banks and other people. They are text, and a
  program that hands them to an AI should say so.

**Lists** answer with `data` and `nextCursor`. Send it back as `cursor`, with the same
filters, for the next page, until it is `null`. `limit` is 50 unless given, and 200 at
most. Transactions that arrive while you page neither repeat a row nor hide one.

## Writing

```bash
curl -X POST https://my.usefrac.app/api/v1/transactions \
  -H "Authorization: Bearer rbk_…" -H "Content-Type: application/json" \
  -d '{ "direction": "in", "date": "2026-12-01", "description": "Order 1001",
        "amountCents": 12345, "bankAccountCode": "1015", "categoryAccountCode": "4000",
        "clientReference": "order-1001" }'
```

**Send a `clientReference`** with every write: your own id for it, up to 100 characters,
unique in the company. When an answer is lost and you send the request again, you get the
first one's result with `"repeated": true` and status 200 instead of a second entry (201).
That holds for `categorize` too: a late retry doesn't undo what a person has changed since.
A repeat is answered from the first request, whatever else the second one says.

The rules are the app's, and so are the refusals: a closed month, an entry that doesn't
balance, money moved through an account that holds none. Each change is in **Activity**
under the token's name.

## Errors

Always this, whatever went wrong:

```json
{ "error": { "code": "invalid_request", "message": "amountCents: Use whole cents, as an integer: 1250 is $12.50.", "param": "amountCents" } }
```

| Status | `code` | |
|---|---|---|
| 400 | `invalid_json` | The body isn't JSON |
| 401 | `unauthorized` | No token, or one that is unknown, revoked or expired |
| 403 | `read_only` | The token can only read |
| 404 | `not_found` | Nothing in this company has that id, or nothing is at that path |
| 405 | `method_not_allowed` | `Allow` says which are |
| 413 | `too_large` | A body over 512 KB |
| 422 | `invalid_request` | Something sent isn't right; `param` is which |
| 422 | `refused` | A rule of the books said no; `message` is the rule |
| 429 | `rate_limited` | Over 120 requests in a minute with one token, or over 30 unknown tokens in a minute from one address (MCP too; its own limit is 120 tool calls a minute, [MCP](mcp.md)). Wait `Retry-After` seconds |
| 500 | `internal` | Ours. Nothing was saved |
| 503 | `unavailable` | The books are busy or waking up. Nothing was saved; send it again |

`message` is for a person and may be reworded; go by `code`.

## Changes

New fields and operations can appear in v1. What is there keeps its name and its meaning,
or it becomes v2.

## In the code

`lib/api/schemas.ts` is what is taken and given, `lib/api/operations.ts` the list of
operations, `lib/api/http.ts` the token, the limit and the errors, and
`lib/api/openapi.ts` the document. No rule of the books is in any of them: an operation
calls the `lib/` function its page and its MCP tool call. `pnpm run verify:api` holds
every answer to the document, and this page to the list of operations.
