# UI

[shadcn/ui](https://ui.shadcn.com), style `radix-vega` — the classic look, which theme builders
such as [tweakcn](https://tweakcn.com) design for — with lucide icons; all recorded in
`components.json`. The components are copied into `components/ui/` and are ours to edit;
`pnpm dlx shadcn@latest add <name>` adds one.

**Theme.** Every colour is a CSS variable in `app/globals.css`, with a light set on `:root` and
a dark set on `.dark`. The look is the Frac website's, whose product shots are drawn from
this app: white pages with a warm-grey rail for the sidebar (a blue-black surface and a
darker rail in dark), hairline rules, 4–8 px corners, Geist for words and Geist Mono for
ledger figures. **Ink** `#1a1b1c` is the light theme's action colour (buttons are Ink with
white type); **Flame** `#ff762b` is the dark theme's, with Ink type. Flame is never text on
white (3.3:1); the deeper orange (`--warning`, `--sidebar-primary`, the current page's icon
in the sidebar) is. Focus is a blue outline (`--ring`), except inside a menu, a select or a
tab list, where the focused item's ring is the foreground: the blue is under 3:1 on those
fills. Green (`--positive`) is money in. The colour rules, with their contrast figures, are
in the comment above `:root` in `app/globals.css`; change a token there and the comments in
`components/ui/` that argue from its ratios (`button.tsx`, `badge.tsx`, `tabs.tsx`) with it.
Applying a theme from a builder (`pnpm dlx shadcn@latest add <its /r/themes/… URL>`)
rewrites the variables and so replaces all of this: it is how to try another look, not
how to adjust this one. The web fonts are self-hosted through `next/font`
in `app/layout.tsx`, which sets `--font-geist` and `--font-geist-mono`; other fonts mean
changing the imports there and the `--font-*` stacks in `@theme inline` (heading included).
Delete the `--font-*` copies a theme builder writes into `:root` and `.dark`: they aren't
inert — they name fonts next/font never registers.
Style with the semantic utilities — `bg-background`,
`bg-card`, `bg-muted`, `text-muted-foreground`, `border`, `text-destructive` — never a palette
colour (`text-emerald-700`), or a theme change won't reach it. books adds four of its own:
`text-positive` (money in, success, balanced), `text-negative` (money out), `text-warning`
(needs attention) and `bg-scrim` (the dimmed page behind a dialog or sheet), and matching `positive` / `warning` variants on `Badge` and `Alert`. Light,
dark or system is per browser, via `next-themes` (the user menu at the bottom of the sidebar,
and Settings → General). Re-running `shadcn init … --reinstall` (to change the component style) rewrites
`components/ui/`, so re-add those two variants afterwards — `tsc` points at every use.
`cn` is imported from `@/lib/utils`, the path `components.json` names, everywhere.
`components/ui/` holds only what something imports: an export, a variant or a theme
token nothing uses is deleted rather than kept as library surface, and `shadcn add`
brings it back when it is wanted.

**Shared pieces** in `components/`: the shell (`AppSidebar`, `AppHeader`, `WorkspaceSwitcher`,
`NavUser`, `SettingsDialog`, `CommandPalette`, with the nav in `nav.ts` — the books and
reports on top; a Settings group of Integrations, Rules, Team, Activity, MCP and General pinned to
the bottom, General being a dialog opened in place rather than a page. ⌘K / Ctrl+K, or
the search in the top bar, opens the palette: every page from `nav.ts` (with its
`keywords`), the other companies, and accounts and transactions from `lib/search.ts`. What the palette and General show is in `CommandPaletteBody` and `SettingsDialogBody`, fetched with `next/dynamic` the first time each is opened; whether each is open stays in its provider, which every page loads, so the first press counts), `PageHeader`, `ReportIntro`, `StatCard`, `ReportSection`,
`PeriodPicker`, `AsOfPicker`, `YearNav` (the years a page can be opened for), `DatePicker` (takes and gives `YYYY-MM-DD`, like
`<input type="date">`), `FormDialog` with its `FormField`, `TextField`, `DateField` and `CheckField` (a dialog
with a form in it: `required` marks a field, `error` names what is wrong under it and
takes focus there; it opens from its `trigger`, or from `open` / `onOpenChange` where a
row's menu opens it), `AccountCombobox` (searchable account picker, grouped by type),
`BankLogo` (Brex, Ramp, Mercury, Meow and Wise's marks), `CopyButton` and
`charts/MonthlyFlow` (with a Table tab of the same figures). Reach for these before building a variant.

**The Overview** (`app/(app)/page.tsx`) is two pages. A company with no journal entry yet
gets the setup checklist, `components/overview/SetupView.tsx`: books opened, connect a bank
(each tile opens Integrations with `?connect=<bank>`, which opens that bank's dialog),
connect an AI, invite a cofounder, with progress from `lib/setup.ts`. What's still
undone after that — a bank with no balance check, the AI, a teammate — stays above the
dashboard as "Finish setting up" (dismissible per browser) instead of vanishing. The first entry,
synced or by hand, switches it to the dashboard: each feed's last sync, cash on hand with
its month ends (`cashByMonth` in `lib/timeseries.ts`) and runway as two years of month
cells (`components/overview/`), the month's profit with money in and money out, burn, revenue, the uncategorized queue, income against
expense, top expenses and recent activity. Figures in the dashboard are set in Geist Mono.

Runway (`lib/runway.ts`, shared by the Overview, /reports/runway and `get_runway`)
divides cash on hand **less what is owed on the cards** — card spending is in burn the
day it's charged but leaves the bank only when the card is paid — by a month's burn.
Gross burn (expenses) is the headline; net burn (less 4000–4099 sales revenue) sits beside
it. A burn window is divided by the months the books actually cover, and under half a
month there is no rate: runway reads "—" rather than a figure several times too long.
It reads "—" too while no bank has had money in the books: a company on a card feed
alone has no cash Frac can see, and the card owed would read "Out of cash".

**Transactions** (`app/(app)/transactions/page.tsx`) has views above the list, `?status=`:
all, `review` (`needsReview` in `lib/transactions.ts`: booked to either Uncategorized
account and still open to a new category, so not reversed or in a closed period; the
Overview's "To review" and the MCP tool count the same), `in`, `out` (`MONEY_OUT` in
`lib/feedBooking.ts`, or for a matched transfer on a bank's list, that bank's own line) and
`pending`, shown once there is any. Each view's count is what it would list with the
period, account and search as they are. Where AI is on ([AI](ai.md)), To review offers
**Suggest categories**, and a row still in Uncategorized shows the account suggested as a
button under its picker (`CategoryCell`'s `suggestion`), with the reason in small text.

**Ask** (`app/(app)/ask/`) is the chat about the books, in the sidebar and ⌘K only where AI
is on (`components/nav.ts → navFor`). Questions read as headings with the answer under
them, plain text always, then "From" and the pages it came from. The box stays at the
bottom of the screen; the page follows the answer down until someone scrolls up. A screen
reader is told "Answered", not read the words as they arrive.

Conventions: tables sit flush in `<Card className="gap-0 overflow-hidden py-0">`; money is
right-aligned (the body sets tabular numbers); the cell that names a row is a
`TableRowHead`, and a table that can be wider than its card gets an `aria-label`, which
names both the table and its scrolling region; a submit button is never `disabled`:
`aria-disabled` while its action runs, and pressed early it says what is missing and
goes to it; confirmations are `AlertDialog`, never
`confirm()`; a client calls a server action through `runAction` (`lib/runAction.ts`), so a
throw is a toast rather than an error boundary, and failures are `toastError(...)` (stays
until dismissed) or, inside a dialog, an inline `Alert` (`runAction(…, { quiet: true })`):
a toast is outside an open dialog, where a screen reader doesn't go; an action that calls `revalidateBooks()` returns the
fresh page with its response, so clients never `router.refresh()` after one; a row with
several actions gets a `…` `DropdownMenu`; every date formatter is in `lib/period.ts` and
pinned to UTC. Ledger dates are calendar days at UTC midnight; a bank that reports an
instant (Meow, Wise, a pending Brex charge) is booked on the day it fell in the company's
time zone (Settings → General, default New York — `bankDay` in `lib/period.ts`), and the
Overview's "this month" follows that zone too. Rows synced before 2026-10-13 kept the
instant.
