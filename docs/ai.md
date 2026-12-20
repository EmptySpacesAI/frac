# AI in the app

Frac asks a model about one thing: the payees the categorizer couldn't place. It is off
until two people say otherwise:

1. **Whoever runs the server** sets `ANTHROPIC_API_KEY`. Without it nothing in the app
   mentions AI, and the code that calls Anthropic is never reached.
2. **An owner of the company** turns AI on in Settings → General, where it says what is
   sent. Every company starts with it off, and turning it off stops it at once.

The other direction, your own assistant reading and keeping the books, is
[MCP](mcp.md). It needs none of this.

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

Only when someone presses the button, and only this:

| | |
|---|---|
| Sent | Each payee's name as the bank writes it (which can be a person's), whether money went in or out, the chart of accounts (codes, names and types), the business type and industry |
| Not sent | Amounts, dates, card and reference numbers and email addresses, all taken out of the bank's text, as is the company's own name where the text spells it; payments that name an owner; bank credentials; attached files |

Settings says the same in fewer words. If you change what `lib/ai/` sends, change both.

What Anthropic does with it is in its own
[commercial terms](https://www.anthropic.com/legal/commercial-terms) and the settings of
the account the key belongs to. If you host Frac for other people, they are your
customers and Anthropic is your supplier: say so in your privacy policy before you set
the key.

What a bank line says is written by strangers. It reaches the model as data in the
message, never in its instructions, and since an answer can only ever be an account to
show, a line that talks the model round changes nothing but a suggestion.

## What it costs

Anthropic bills the key's owner for what is used. One company can use at most
`AI_DAILY_CALLS` calls (200) and `AI_DAILY_TOKENS` tokens (500,000) in a day, counted in
`AiUsage` and starting again at midnight UTC. A call is counted before it is made with
the most it could use, then corrected, so many at once can't slip past together
(`lib/ai/usage.ts`). Past the limit the app says so and sends nothing. Reading cached
text counts a tenth.

The limit is per company. If anyone can sign up to your server, also set a spending
limit on the key in the [Claude Console](https://platform.claude.com).

`AI_MODEL` picks the model; the default is `claude-opus-5-5`. Any Claude model from 4.5 on
should do, and a smaller one costs less and guesses worse. When the model's own safety checks decline a request, Anthropic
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
files transactions. `ANTHROPIC_API_BASE` is not read in production.
