# AI in the app

Frac uses a model for two things: a chat that answers questions from the books, and a
suggested category for payees the categorizer couldn't place. Neither can change the
books. Both are off until two people say otherwise:

1. **Whoever runs the server** sets `ANTHROPIC_API_KEY`. Without it nothing in the app
   mentions AI, and the code that calls Anthropic is never reached.
2. **An owner of the company** turns AI on in Settings → General, where it says what is
   sent. Every company starts with it off, and turning it off stops it at once, an answer under way included.

The other direction, your own assistant reading and keeping the books, is
[MCP](mcp.md). It needs none of this.

## Ask: a chat about the books

**Ask** is in the sidebar where AI is on. Anyone in the company can use it, viewers
included; a demo visitor can't. It looks things up, then answers, with links under the
answer to the pages it came from.

- **It can only read.** The model is given 19 of the [MCP server's](mcp.md) read-only
  tools, named one by one in `lib/ai/chat.ts → CHAT_TOOLS`, and none that writes, sends or
  fetches anything. They run over the workspace's own database client, so row-level
  security keeps it to the one company.
- **Figures come from the books.** The tools call the functions the pages render, and the
  model is told to quote only what they returned. It can still misread one, which is why
  the links are there. They are worked out from the lookups that ran
  (`lib/ai/chatSources.ts`), not written by the model, so they can't point anywhere else.
- **It ends.** One question gets at most 8 calls to the model, 16 lookups (three running
  at a time), 3 minutes and a fixed amount of reading. A result too long to read whole is refused, never cut, and the
  model asks for less.
- **Nothing is kept.** The conversation lives in the open page, is sent along with each
  next question, and is gone when the page is left.

Answers are shown as plain text, whatever is in them.

## Category suggestions

**To review**, on Transactions, offers **Suggest categories** when it holds payees
nobody has filed. One press asks about up to 25 of them (`lib/ai/suggest.ts`), and each
answer shows under its rows with a short reason. Clicking it is the same as picking that
account from the list: it books the row, teaches the rule, moves the payee's other rows
and can be undone. The model itself books nothing and teaches nothing.

- The categorizer runs first and alone. Its rules, its vendor table and their order
  ([Categorisation](bookkeeping.md#categorisation)) don't know the model exists.
- A payee is asked about once. The answer is kept (`AiSuggestion`), "can't tell"
  included. When the account it named is deleted, archived or marked as a bank, the answer
  no longer counts and the payee can be asked about again.
- Only the whole of To review has the button, not a search or a month of it: it asks about
  the newest payees, wherever they are in the list.
- The account named has to be on the company's own chart and one a suggestion may name.
  It is never a bank or a card (the 2000s), equity, an owner's account, or Uncategorized, and money
  out is never income. Anything else counts as "can't tell".
- An owner's own transfers are never asked about: what they are goes by what the company
  owes that day, not by who was paid.

## What is sent

Nothing until someone asks a question or presses **Suggest categories**. Then, to
Anthropic:

| For a question | |
|---|---|
| Sent | The question, the conversation so far, the day, and what the lookups return: balances, reports, transactions and entries with their amounts, descriptions and people's names, invoices and bills with their numbers, dates, amounts and who they are for or from, inventory items with what is in stock and what it cost, rules, classes, locations and tags, the names of attached files, which banks are connected and how their last sync went |
| Not sent | Who is asking, bank credentials, what is in attached files, what people wrote in notes on transactions, the activity log |

| For suggestions | |
|---|---|
| Sent | Each payee's name as the bank writes it (which can be a person's), whether money went in or out, the chart of accounts (codes, names and types), the business type and industry |
| Not sent | Amounts, dates and email addresses, and what looks like a card or reference number, all taken out of the bank's text, as is the company's own name where the text spells it; payments that name an owner; bank credentials; attached files |

Settings says the same in fewer words. If you change what `lib/ai/` sends, change both.

What Anthropic does with it is in its own
[commercial terms](https://www.anthropic.com/legal/commercial-terms) and the settings of
the account the key belongs to. If you host Frac for other people, they are your
customers and Anthropic is your supplier: say so in your privacy policy before you set
the key.

What a bank line says is written by strangers, and any of it could be aimed at a model. It
reaches this one as data, inside a lookup's result or the list of payees, and never in its
instructions. If a line talks it round anyway, the worst that comes of it is a wrong
answer or a wrong suggestion, about the company's own books, to the company's own people:
there is nothing it could call to change them or send them anywhere. `verify:ai` runs that
case, with a model that does what the line says.

## What it costs

Anthropic bills the key's owner for what is used. Three limits stand between that bill and
whoever is asking, each for a day that starts again at midnight UTC:

| Limit | Calls | Tokens | Set with | Counted in |
|---|---|---|---|---|
| One company | 200 | 500,000 | `AI_DAILY_CALLS`, `AI_DAILY_TOKENS` | `AiUsage` |
| One person, over every company they are in | 600 | 1,500,000 | `AI_USER_DAILY_CALLS`, `AI_USER_DAILY_TOKENS` | `AiUserUsage` |
| The whole server | 10,000 | 25,000,000 | `AI_SERVER_DAILY_CALLS`, `AI_SERVER_DAILY_TOKENS` | `AiServerUsage` |

A call is counted before it is made with the most it could use, then corrected, so many
at once can't slip past together, and against all three or none (`lib/ai/usage.ts`). Past
a limit the app says which and sends nothing. Reading cached text counts a tenth.

A company's count is deleted with the company. The other two are global tables tied to
nothing that can be deleted, so deleting a company and making another doesn't start
anyone's day again. On top of the day's limits one person gets 12 questions and 6 presses
of **Suggest categories** a minute.

A question is usually two to four calls. The server's limit is where the bill stops if
anyone can sign up to your server and makes accounts to get round the other two: set it
to what you are willing to spend in a day, and set a spending limit on the key in the
[Claude Console](https://platform.claude.com) as well.

`AI_MODEL` picks the model; the default is `claude-opus-5-5`. Any Claude model from 4.5 on
should do, and a smaller one costs less and guesses worse. Before changing how `lib/ai/`
calls the API, read the installed `@anthropic-ai/sdk`: the calls here are its beta ones. When the model's own safety checks decline a request, Anthropic
answers it with another of its models where the model chosen allows that
(`lib/ai/client.ts → fallbackFor`).

## Working on it

`pnpm run verify:ai` covers all of the above against a stand-in for the API
(`scripts/mockAnthropic.ts`) and never uses a real key. To see the screens without one:

```bash
pnpm tsx scripts/mockAnthropic.ts 4600
ANTHROPIC_API_KEY=stand-in ANTHROPIC_API_BASE=http://localhost:4600 pnpm dev
```

The stand-in's answers are canned. It shows how the app behaves, not how well a model
answers or files transactions. `ANTHROPIC_API_BASE` is not read in production.
