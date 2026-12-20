---
name: reports-and-runway
description: Answer questions about a company's finances from its Frac books — profit and loss, balance sheet, cash flow, trial balance, burn and runway, payments by payee, year-end — for any period. Use when the user asks how the business is doing, what they spent or earned, cash, burn, runway, contractor totals, or for a report.
---

Pick the report that answers the question, run it for the period asked, and present the tool's figures.

Which tool:

- "How are we doing", cash, burn, what needs attention: `get_company_overview`.
- Income and expenses for a period and net income, or a column per month for an update or a deck: `get_profit_and_loss` (`by_month: true`, up to 24 months), or beside the period before and the same days last year (`compare: true`).
- What the company owns and owes on a day: `get_balance_sheet` (`as_of`).
- Where cash came from and went: `get_cash_flow`.
- Every account's balance, debits and credits: `get_trial_balance`.
- How long the cash lasts at which burn rate, with what-ifs (`one_time_spend`, `monthly_revenue`): `get_runway`.
- What each contractor or vendor was paid, the starting list for 1099s: `get_payments_by_payee` (defaults to last calendar year; anyone at that year's threshold is flagged).
- Who is owed a 1099-NEC and what is still missing to file it: `get_1099_contractors`. Never ask for or repeat a taxpayer number in the chat: they are typed into Frac's 1099s page.
- The year on one page: `get_year_end`.
- The budget against what happened, for a month and the year through it: `get_budget`.
- The year by line of the company's tax form, for a preparer: `get_tax_report`. Pass on its `notes`; it adjusts nothing.
- Every line on one account: `get_account_ledger`.
- Who changed what: `list_activity`.

Periods: `period` is `month` (this month to date), `lastMonth`, `qtd`, `ytd` or `all`; or give `from` and `to` as YYYY-MM-DD. Always say which period the figures cover.

Presenting:

- Tables for rows of accounts; US dollars with two decimals; totals as the tool gives them.
- Cash basis: income counts when received and expenses when paid. Say so when the user asks about invoices owed or bills due.
- Only 4000–4099 is sales revenue; other 4000s are income but not revenue. Gross burn is expenses; net burn takes revenue off.
- Runway's `not_enough_history` means the window covers under half a month of books; say so rather than guessing.

Rules:

- Use the report tools; do not compute a report by summing transactions.
- Do not invent figures, trends or comparisons the tools did not return.
- Exporting a report to a file is done in the Frac app, not here.
- The books are a record, not tax or legal advice; for filings, point the user to their CPA.
