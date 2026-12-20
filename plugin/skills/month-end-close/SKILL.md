---
name: month-end-close
description: Close a month in Frac — run the close checklist, clear what it flags, confirm the month's figures with the user, and close the books only when the user asks. Use when the user asks to close the books, do month-end or year-end, or asks whether a period is ready to close.
---

Closing locks every entry dated on or before a day. It is the user's decision, made once the checklist is clear.

1. If the user wants current data and the connection may write, call `sync_banks` first; otherwise read the last sync time from `get_company_overview` and mention it.
2. Call `get_close_checklist` with `through` set to the last day of the period (it defaults to last month). Leave `from` out: it then checks everything `close_books` through that day would lock — from the day after the current close date, or from the beginning of the books if they have never been closed — so a year-end close checks the whole year, not December alone. Report the `from` and `through` it checked, each check with its status and detail, and whether the period is `ready`. If it answers that the books are already closed through that day, there is nothing new to close.
3. Work the open checks with the user:
   - Transactions waiting for a category: the categorize-what-is-left skill.
   - Card charges not yet settled: they are booked when they settle; nothing to do but wait for the feed.
   - A bank the books disagree with: compare `books_vs_bank` from `get_company_overview`. For a bank without a balance feed, `set_opening_balance` books the difference against 3950 Opening Balance Equity — only with a statement balance the user has confirmed.
   - A Wise residual: `book_fx_residual` moves it to 4950 Realized FX gain/loss.
   - Notes for the CPA (money owed to founders, opening balance equity): relay them; there is nothing to book.
4. Show the month: `get_profit_and_loss` for the period and `get_balance_sheet` as of its last day. Ask the user to confirm the figures look right.
5. Only when the user explicitly asks to close, and `close_books` is among the available tools (an owner's or an accountant's connection with read and write access), call `close_books` with `through` set to that day. Explain first: after closing, nothing dated in the period can be categorized, split, matched, added or deleted; a wrong category there is fixed by `reclassify_transaction`, an entry dated today, and `reverse_journal_entry` undoes only what didn't happen; a later close date replaces the earlier one.
6. Never call `reopen_books` unless the user asks for exactly that, and say what it undoes.

Rules:

- Do not close on your own initiative, and do not treat "is it ready?" as a request to close.
- Figures come from the report tools, never from adding up transactions yourself.
- If `close_books` is not available, say the connection cannot close the books (it is not an owner's or an accountant's, or it is read only); do not try another route.
