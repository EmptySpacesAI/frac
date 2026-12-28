import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import PeriodPicker from "@/components/PeriodPicker";
import { requireWorkspace } from "@/lib/auth/workspace";
import type { WorkspaceDb } from "@/lib/db";
import { accountOption, isBalanceSheetType, pickBankLine, categorySide } from "@/lib/accounts";
import type { Account } from "@prisma/client";
import { periodParams, resolvePeriod, type Period } from "@/lib/period";
import { type AccountType } from "@/lib/types";
import { cn } from "@/lib/utils";
import Link from "next/link";
import { BookOpen, CircleCheck, Receipt, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import AccountFilter from "./AccountFilter";
import Search from "./Search";
import AddTransactionButton from "./AddTransactionButton";
import TransactionRow from "./TransactionRow";
import Pager from "@/components/Pager";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { canRecur } from "@/lib/recurring";
import { listWhere, viewCounts, VIEWS, type ListFilter, type View } from "@/lib/transactionViews";
import { idleFeedAccountIds } from "@/lib/setup";
import { loadKnowledge } from "@/lib/categorize";
import { mercuryCategoryCodes } from "@/lib/syncMercury";
import { whyCategorized } from "@/lib/categorize/why";
import { manualTwins } from "@/lib/duplicates";
import { reclassifiedTo } from "@/lib/reclassify";
import { SelectAll, SelectionProvider, type Tickable } from "./Selection";
import LabelFilters from "./LabelFilters";
import { listLabels } from "@/lib/labels";
import { NO_LABEL, type LabelOption } from "@/lib/labelKinds";
import { aiOn } from "@/lib/ai/config";
import { payeesToAsk, storedSuggestions, suggestionFor } from "@/lib/ai/suggest";
import SuggestButton from "./SuggestButton";
import { pageParam, single } from "@/lib/searchParams";
import { companyNow } from "@/lib/companyClock";
import { mayEdit, type Role } from "@/lib/roles";
import { shownFilename } from "@/lib/documents";
import { mayDeleteNote, NOTE_ORDER, NOTE_SELECT } from "@/lib/notes";

export const dynamic = "force-dynamic";

export const metadata = { title: "Transactions" };

// Column headings: small caps on a muted header row.
const HEAD = "text-xs font-medium text-muted-foreground";

// Rows per page. Every row hydrates a combobox and a dialog or two, so the
// page is paged rather than capped (H14).
// A row is about 10 KB of page, and a small server takes seconds to write 250.
const PAGE_SIZE = 100;

// The views above the list (?status=, all of them when absent): what still
// needs a category (needsReview in lib/transactions.ts, both Uncategorized
// buckets), which way the money went, and the card charges that haven't
// settled. lib/transactionViews.ts has each one's filter and its count.
const STATUSES = VIEWS;
type Status = View;
const EMPTY_VIEW: Record<Status, string> = {
  review: "Nothing to review",
  in: "No money in",
  out: "No money out",
  pending: "Nothing pending",
};
const STATUS_LABEL: Record<Status | "all", string> = {
  all: "All",
  review: "To review",
  in: "Money in",
  out: "Money out",
  pending: "Pending",
};

type SP = Promise<{
  account?: string;
  q?: string;
  from?: string;
  to?: string;
  period?: string;
  page?: string;
  status?: string;
  class?: string;
  location?: string;
  tag?: string;
}>;

/** The class, location and tag the list is narrowed to, as the URL carries them. */
type LabelParams = { class?: string; location?: string; tag?: string };

export default async function TransactionsPage({ searchParams }: { searchParams: SP }) {
  const { db, role, userId, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  // Without NUL bytes: Postgres refuses one in text, and a pasted ?q=%00 was
  // the error page rather than no results.
  const query = sp.q?.replace(/\0/g, "").trim() || undefined;
  const page = pageParam(sp.page);
  const status = STATUSES.find((s) => s === sp.status) ?? null;

  // One round of reads before the list's own (S91, D3-6), the company's clock
  // among them. The idle check takes the same account list rather than
  // reading it again: one read, awaited by both.
  const accountsRead = Promise.resolve(db.account.findMany({ where: { isArchived: false }, orderBy: { code: "asc" } }));
  const [now, allAccounts, idle, lockedThrough, labels, ai] = await Promise.all([
    companyNow(db),
    accountsRead,
    idleFeedAccountIds(db, accountsRead),
    booksLockedThrough(db, { view: true }),
    listLabels(db, { archived: true }),
    // A viewer, the demo's visitor included, could accept no suggestion.
    mayEdit(role) && aiOn(db),
  ]);
  // Default to "all" — daily workflow wants every historical entry visible
  // until the user actively narrows down. Reports default to YTD instead.
  // The presets on the company's calendar, not the server's (R-M17).
  const period = resolvePeriod(sp.from, sp.to, sp.period, "all", now, await fiscalStartMonth(db));
  // The pickers skip the feed accounts of banks the company doesn't use (S96).
  const accounts = allAccounts.filter((a) => !idle.has(a.id));

  // Archived accounts are left out of the pickers but still have
  // transactions, and an archived account's ledger links here.
  const activeAccount = sp.account
    ? allAccounts.find((a) => a.id === sp.account) ?? (await db.account.findUnique({ where: { id: sp.account } }))
    : null;

  // Only a label there is, of the right kind: anything else in the URL is no filter.
  const labelled: LabelParams = {};
  for (const [param, kind] of [["class", "CLASS"], ["location", "LOCATION"], ["tag", "TAG"]] as const) {
    const v = sp[param];
    if (labels.some((l) => l.id === v && l.kind === kind) || (v === NO_LABEL && kind !== "TAG")) labelled[param] = v;
  }

  return (
    <TransactionsView
      labels={labels}
      labelled={labelled}
      db={db}
      accounts={accounts}
      account={activeAccount}
      q={query}
      period={period}
      page={page}
      status={status}
      lockedThrough={lockedThrough}
      ai={ai ? workspace.id : null}
      reader={{ userId, role }}
    />
  );
}

// A null period is all time, whatever the list is narrowed to now.
function pageHref(period: Period | null, account: Account | null, labelled: LabelParams, q: string | undefined, page: number, status: Status | null) {
  const p = period ? periodParams(period) : new URLSearchParams({ period: "all" });
  for (const [k, v] of Object.entries(labelled)) if (v) p.set(k, v);
  if (account) p.set("account", account.id);
  if (q) p.set("q", q);
  if (status) p.set("status", status);
  if (page > 1) p.set("page", String(page));
  return `/transactions?${p.toString()}`;
}

// With ?account= it is the transactions whose entry touches that account —
// still one row per transaction with every control, so a filter narrows the
// work rather than leaving it. That account's debits, credits and running
// balance are its ledger, /accounts/[id].
async function TransactionsView({
  db,
  labels,
  labelled,
  accounts,
  account,
  q,
  period,
  page,
  status,
  lockedThrough,
  ai,
  reader,
}: {
  db: WorkspaceDb;
  labels: LabelOption[];
  labelled: LabelParams;
  accounts: Account[];
  account: Account | null;
  q?: string;
  period: Period;
  page: number;
  status: Status | null;
  lockedThrough: Date | null;
  /** The company's id where suggestions may be asked for and accepted, else null. */
  ai: string | null;
  /** Who is reading, for which notes they may delete. A demo visitor is a viewer. */
  reader: { userId: string; role: Role };
}) {
  // On a bank's or a card's own list a matched transfer is money in or out of
  // it, read from its line (TransactionRow's viewLine).
  const filter: ListFilter = {
    from: period.from,
    to: period.to,
    accountId: account?.id,
    bankView: !!account && isBalanceSheetType(account.type),
    classId: labelled.class,
    locationId: labelled.location,
    tagId: labelled.tag,
    q,
    // "To review" leaves out what the lock won't let anyone change.
    lockedThrough,
  };
  const labelNames = Object.entries(labelled).map(([k, v]) => (v === NO_LABEL ? `no ${k}` : labels.find((l) => l.id === v)?.name));
  const [counts, rows, untransacted, knowledge, suggested, toAsk] = await Promise.all([
    // Each tab counts what it would show with the period, account, labels and
    // search as they are: one statement for all five.
    viewCounts(db, filter),
    db.transaction.findMany({
      where: listWhere(filter, status),
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE + 1,
      // What TransactionRow renders, and what canRecur below reads
      // (clientReference, which stays on the server) — never rawPayload (H14).
      select: {
        id: true,
        description: true,
        date: true,
        amountCents: true,
        source: true,
        isPending: true,
        transferPairId: true,
        classId: true,
        locationId: true,
        tags: { select: { labelId: true } },
        // Never the files: they live in DocumentContent (lib/documents.ts).
        documents: {
          select: { id: true, filename: true, contentType: true, sizeBytes: true, createdAt: true },
          orderBy: { createdAt: "asc" },
        },
        notes: { select: NOTE_SELECT, orderBy: NOTE_ORDER },
        journalEntry: {
          select: {
            id: true,
            memo: true,
            reversesId: true,
            clientReference: true,
            reversedBy: { select: { id: true } },
            lines: {
              select: {
                id: true,
                debitCents: true,
                creditCents: true,
                nativeCurrency: true,
                nativeDebitCents: true,
                nativeCreditCents: true,
                fxRateToUsd: true,
                account: { select: { id: true, code: true, name: true, type: true, isCash: true } },
              },
            },
          },
        },
      },
    }),
    // What the filter can't list: entries on the account with no transaction
    // behind them — opening balances, corrections, reversals. Its ledger has them.
    account && !q && labelNames.length === 0
      ? db.journalEntry.count({
          where: {
            date: { gte: period.from, lte: period.to },
            transaction: { is: null },
            lines: { some: { accountId: account.id } },
          },
        })
      : 0,
    // What the categoriser knows, to say why each row has its category (S27).
    loadKnowledge(db, db.workspaceId),
    ai ? storedSuggestions(db) : new Map(),
    // Only To review offers the button that asks, and only whole: it asks about
    // the newest payees, which a search or a month might not be showing.
    ai && status === "review" && !q && !account && period.presetId === "all" ? payeesToAsk(db).then((p) => p.length) : 0,
  ]);
  const total = counts[status ?? "all"];
  const hasMore = rows.length > PAGE_SIZE;
  // The row is handed what it renders: the entry's clientReference is read
  // here, for canRecur, and goes no further.
  const transactions = (hasMore ? rows.slice(0, PAGE_SIZE) : rows).map(({ journalEntry, ...t }) => ({
    ...t,
    journalEntry: journalEntry && {
      id: journalEntry.id,
      memo: journalEntry.memo,
      reversesId: journalEntry.reversesId,
      reversedBy: journalEntry.reversedBy,
      lines: journalEntry.lines,
    },
    // A name stored before uploads were cleaned shows as it downloads (R-M9).
    documents: t.documents.map((d) => ({ ...d, filename: shownFilename(d) })),
    // Only what the thread shows: whose account wrote it stays here.
    notes: t.notes.map((n) => ({
      id: n.id,
      body: n.body,
      who: n.who,
      through: n.via === "assistant" ? (n.client ?? "an assistant") : null,
      createdAt: n.createdAt,
      canDelete: mayDeleteNote(n, reader),
    })),
    canRecur: journalEntry !== null && canRecur({ ...journalEntry, transaction: t }),
  }));
  // Closed-period rows moved by a correcting entry (S34): the row shows where
  // the amount sits now, not the account the closed entry still names.
  // Hand-added rows the feed has since imported too (S95): only ones dated
  // among the rows shown can be on the page, so that is all the check reads —
  // not every hand-added row of a period that defaults to all time.
  const shownDates = transactions.map((t) => t.date.getTime());
  const [reclassified, mercuryCategory, twins] = await Promise.all([
    reclassifiedTo(
      db,
      transactions.filter((t) => isLocked(t.date, lockedThrough)).flatMap((t) => t.journalEntry?.lines.map((l) => l.id) ?? [])
    ),
    mercuryCategoryCodes(db, transactions),
    shownDates.length > 0
      ? manualTwins(db, { from: new Date(Math.min(...shownDates)), to: new Date(Math.max(...shownDates)) })
      : new Map<string, string>(),
  ]);

  const toOption = (a: Pick<Account, "id" | "code" | "name" | "type">) => ({
    id: a.id,
    code: a.code,
    name: a.name,
    type: a.type as AccountType,
  });
  const toReclassOption = (a: Pick<Account, "id" | "code" | "name" | "type"> | undefined) => (a ? toOption(a) : null);
  // Category dropdown shows every account so a wrong balance-sheet click can
  // be undone from the same cell. Split takes the same list: a payment to a
  // founder splits into what repays 2600 and what is 5210 (R-H6).
  const categoryOptions = accounts.map(toOption);
  // The account being filtered on stays in the filter's list, though the
  // pickers leave it out: archived, or a feed account of a bank not in use.
  const filterAccounts = account && !accounts.some((a) => a.id === account.id) ? [...accounts, account] : accounts;
  const href = (p: number) => pageHref(period, account, labelled, q, p, status);
  // What bulk mode can tick: any row, for its class, location and tags, once
  // the company has some. In To review, what the row's own cell would let
  // you change — one line on its category side, by the server's rule, as
  // TransactionRow reads it. The selection is cut to these, so a row that has
  // left the list (categorised in its cell, another page) is never sent with
  // the rest.
  const activeLabels = labels.filter((l) => !l.isArchived);
  // A viewer, the demo's visitor included, reads the list: no boxes to tick,
  // no Add, and rows without the controls the server would only refuse.
  const canEdit = mayEdit(reader.role);
  const tickable: Tickable[] = !canEdit
    ? []
    : status === "review"
      ? transactions
          .filter((t) => !t.transferPairId && !t.journalEntry?.reversedBy && !isLocked(t.date, lockedThrough))
          .map((t) => {
            const lines = t.journalEntry?.lines ?? [];
            return { id: t.id, side: categorySide(lines, pickBankLine(t.source, lines, t.amountCents)) };
          })
          .filter((t) => t.side.length === 1)
          .map((t) => ({ id: t.id, lineId: t.side[0].id }))
      : activeLabels.length > 0
        ? transactions.map((t) => ({ id: t.id, lineId: null }))
        : [];
  const ledgerHref = account ? `/accounts/${account.id}?${periodParams(period).toString()}` : null;

  return (
    <div>
      <PageHeader
        liveSubtitle
        title="Transactions"
        subtitle={
          `${total} ${total === 1 ? "transaction" : "transactions"} · ` +
          (account ? `${account.code} ${account.name} · ` : "") +
          labelNames.map((n) => `${n} · `).join("") +
          period.label
        }
        actions={
          <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
        }
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Search q={q ?? ""} />
        <div className="flex flex-wrap items-center gap-2">
          <AccountFilter accounts={filterAccounts.map(accountOption)} active={account?.id ?? ""} target="transactions" />
          <LabelFilters labels={labels} active={labelled} />
          {ledgerHref && (
            <Button variant="outline" asChild>
              <Link href={ledgerHref}>
                <BookOpen />
                Ledger
              </Link>
            </Button>
          )}
          {canEdit && (
            <AddTransactionButton
              accounts={accounts.map((a) => ({ ...toOption(a), isCash: a.isCash, currency: a.currency }))}
            />
          )}
        </div>
      </div>

      {ledgerHref && untransacted > 0 && transactions.length > 0 && (
        <p className="mb-3 text-sm text-muted-foreground">
          {untransacted} more {untransacted === 1 ? "entry" : "entries"} on this account{" "}
          {untransacted === 1 ? "has" : "have"} no transaction behind {untransacted === 1 ? "it" : "them"} — see
          its <Link href={ledgerHref} className="underline underline-offset-3">ledger</Link>.
        </p>
      )}

      {/* The base line is an inset shadow, not a border the active tab overlaps
          with -mb-px: that overflowed the scroll box by a pixel and drew a
          vertical scrollbar where scrollbars always show. */}
      <nav aria-label="Views" className="mb-4 flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--border)]">
        {([null, ...STATUSES] as const).map((s) => {
          const n = counts[s ?? "all"];
          // Pending only once there is any: most feeds never have it.
          if (s === "pending" && n === 0 && status !== "pending") return null;
          const active = s === status;
          return (
            <Link
              key={s ?? "all"}
              href={pageHref(period, account, labelled, q, 1, s)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              {s === "review" && n > 0 && <span aria-hidden className="size-1.5 rounded-full bg-warning" />}
              {STATUS_LABEL[s ?? "all"]}
              <span className={cn("font-mono text-xs", s === "review" && n > 0 ? "text-warning" : "text-muted-foreground")}>
                {n.toLocaleString("en-US")}
              </span>
            </Link>
          );
        })}
      </nav>

      {ai && toAsk > 0 && transactions.length > 0 && <SuggestButton workspaceId={ai} payees={toAsk} />}
      {transactions.length === 0 ? (
        <NoTransactions
          q={q}
          ledgerHref={ledgerHref}
          untransacted={untransacted}
          status={status}
          allCount={counts.all}
          filtered={labelNames.length > 0}
          periodLabel={period.presetId === "all" ? null : period.label}
          allTimeHref={pageHref(null, account, labelled, q, 1, status)}
          canEdit={canEdit}
          clearFilterHref={pageHref(period, account, {}, q, 1, status)}
          allHref={pageHref(period, account, labelled, q, 1, null)}
          clearSearchHref={pageHref(period, account, labelled, undefined, 1, status)}
          firstPageHref={page > 1 ? href(1) : null}
        />
      ) : (
        <BulkSelection
          on={canEdit && (status === "review" || activeLabels.length > 0)}
          review={status === "review"}
          options={categoryOptions}
          labels={activeLabels}
          visible={tickable}
        >
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Transactions">
              <TableHeader>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  <TableHead className={cn(HEAD, "w-36 pl-4")}>
                    <SelectAll ids={tickable.map((t) => t.id)} />
                    Date
                  </TableHead>
                  <TableHead className={HEAD}>Description</TableHead>
                  <TableHead className={cn(HEAD, "w-64")}>Category</TableHead>
                  <TableHead className={cn(HEAD, "w-32")}>Account</TableHead>
                  <TableHead className={cn(HEAD, "w-32 text-right")}>Amount</TableHead>
                  <TableHead className="w-24 pr-4">
                    <span className="sr-only">Labels, paperwork and journal entry</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {transactions.map((t, i) => (
                  <TransactionRow
                    key={t.id}
                    txn={t}
                    labels={labels}
                    canEdit={canEdit}
                    isLast={i === transactions.length - 1}
                    categoryOptions={categoryOptions}
                    locked={isLocked(t.date, lockedThrough)}
                    viewAccountId={account?.id}
                    why={whyCategorized(t, knowledge, mercuryCategory.get(t.id))}
                    hasBankTwin={twins.has(t.id)}
                    suggestion={suggestionFor(t, suggested)}
                    reclassifiedTo={toReclassOption(t.journalEntry?.lines.map((l) => reclassified.get(l.id)).find(Boolean))}
                  />
                ))}
              </TableBody>
            </Table>
          </Card>
        </BulkSelection>
      )}
      <Pager page={page} hasMore={hasMore} href={href} />
    </div>
  );
}

// ledgerHref is set when the list is filtered to an account. A view or a
// later page that comes up empty says so, rather than that there is nothing.
function NoTransactions({
  q,
  filtered,
  clearFilterHref,
  periodLabel,
  allTimeHref,
  canEdit,
  ledgerHref,
  untransacted,
  status,
  allCount,
  allHref,
  clearSearchHref,
  firstPageHref,
}: {
  q?: string;
  /** Narrowed to a class, a location or a tag; clearFilterHref is the list without. */
  filtered: boolean;
  clearFilterHref: string;
  /** The period the list is narrowed to, when it isn't all time; allTimeHref is the list without. */
  periodLabel: string | null;
  allTimeHref: string;
  /** False for a viewer, who is told what would fill the list, not to fill it. */
  canEdit: boolean;
  ledgerHref: string | null;
  untransacted: number;
  status: Status | null;
  /** What "All" holds with the same period, account and search. */
  allCount: number;
  allHref: string;
  /** The same list without the search. */
  clearSearchHref: string;
  /** Set on a page past the first. */
  firstPageHref: string | null;
}) {
  if (firstPageHref) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>Nothing on this page</EmptyTitle>
          <EmptyDescription>
            <Link href={firstPageHref}>Back to the first page</Link>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (status && allCount > 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">{status === "review" ? <CircleCheck /> : <SearchX />}</EmptyMedia>
          <EmptyTitle>{EMPTY_VIEW[status]}</EmptyTitle>
          <EmptyDescription>
            {status === "review" && "Every transaction here has a category. "}
            <Link href={allHref}>
              See all {allCount.toLocaleString("en-US")} {allCount === 1 ? "transaction" : "transactions"}
            </Link>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">{q || filtered ? <SearchX /> : <Receipt />}</EmptyMedia>
        {q ? (
          <>
            <EmptyTitle>No transactions match &ldquo;{q}&rdquo;</EmptyTitle>
            <EmptyDescription>
              Search looks at descriptions, memos and amounts. <Link href={clearSearchHref}>Clear the search</Link>
            </EmptyDescription>
          </>
        ) : filtered ? (
          <>
            <EmptyTitle>Nothing has that label here</EmptyTitle>
            <EmptyDescription>
              Set classes, locations and tags on a transaction&rsquo;s row. <Link href={clearFilterHref}>Clear the filter</Link>
            </EmptyDescription>
          </>
        ) : ledgerHref ? (
          <>
            <EmptyTitle>No transactions touch this account</EmptyTitle>
            <EmptyDescription>
              {untransacted > 0 ? (
                <>
                  Its {untransacted} {untransacted === 1 ? "entry has" : "entries have"} no transaction
                  behind {untransacted === 1 ? "it" : "them"} — they&rsquo;re on
                  its <Link href={ledgerHref}>ledger</Link>.
                </>
              ) : (
                <>
                  Nothing in this period. Its full history is on
                  its <Link href={ledgerHref}>ledger</Link>.
                </>
              )}
            </EmptyDescription>
          </>
        ) : periodLabel ? (
          // An empty period isn't empty books: other periods may well have rows.
          <>
            <EmptyTitle>No transactions in {periodLabel}</EmptyTitle>
            <EmptyDescription>
              <Link href={allTimeHref}>See every transaction</Link>
            </EmptyDescription>
          </>
        ) : (
          <>
            <EmptyTitle>No transactions yet</EmptyTitle>
            <EmptyDescription>
              {canEdit ? (
                <>
                  Connect a bank in <Link href="/integrations">Integrations</Link>, or add one by hand.
                </>
              ) : (
                "They show here once a bank is connected or one is added by hand."
              )}
            </EmptyDescription>
          </>
        )}
      </EmptyHeader>
    </Empty>
  );
}

/** Checkboxes where there is something to do with them: To review (S55), and everywhere once there are labels. */
function BulkSelection({
  on,
  review,
  options,
  labels,
  visible,
  children,
}: {
  on: boolean;
  review: boolean;
  options: Array<{ id: string; code: string; name: string; type: AccountType }>;
  labels: LabelOption[];
  visible: Tickable[];
  children: React.ReactNode;
}) {
  return on ? (
    <SelectionProvider review={review} options={options} labels={labels} visible={visible}>
      {children}
    </SelectionProvider>
  ) : (
    <>{children}</>
  );
}
