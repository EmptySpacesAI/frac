import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import ReportIntro from "@/components/ReportIntro";
import PeriodPicker from "@/components/PeriodPicker";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import { formatDate, periodParams, resolvePeriod } from "@/lib/period";
import { sourceLabel } from "@/lib/types";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import EntryActions from "../transactions/EntryActions";
import NewEntryButton from "../transactions/NewEntryButton";
import ExportButton from "@/components/ExportButton";
import Pager from "@/components/Pager";
import { BookOpen, Lock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Card } from "@/components/ui/card";
import { pageParam, single } from "@/lib/searchParams";
import { likeText } from "@/lib/likeText";
import Link from "next/link";
import Search from "../transactions/Search";
import { accountOption } from "@/lib/accounts";
import { closingEntryIds } from "@/lib/balances";
import { RETAINED_EARNINGS_CODE } from "@/lib/accounts";
import { RECLASS_PREFIX } from "@/lib/reclassify";
import { companyNow } from "@/lib/companyClock";
import { canRecur } from "@/lib/recurring";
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
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export const dynamic = "force-dynamic";

export const metadata = { title: "Journal" };

type SP = Promise<{ q?: string; from?: string; to?: string; period?: string; page?: string }>;

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

// Entries per page; each carries a menu and two dialogs to hydrate (H14).
// A row is about 10 KB of page, and a small server takes seconds to write 250.
const PAGE_SIZE = 100;

// Every JournalEntry as its debit/credit lines — the book itself. Daily work
// happens on /transactions (one row per bank transaction); this is where an
// entry with no bank transaction behind it is written, and where any entry is
// audited line by line.
export default async function JournalPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  const q = sp.q?.trim() || undefined;
  const page = pageParam(sp.page);

  // The reads that need the period wait for the company's clock (R-M17: the
  // presets on the company's calendar, not the server's); the rest don't.
  const [accounts, lockedThrough, closing, [period, total, sums, rows]] = await Promise.all([
    db.account.findMany({ where: { isArchived: false }, orderBy: { code: "asc" } }),
    booksLockedThrough(db, { view: true }),
    // The statements' own rule (lib/balances.ts → closingEntryIds), so the
    // badge can't disagree with what they leave out.
    closingEntryIds(db),
    Promise.all([companyNow(db), fiscalStartMonth(db)]).then(([now, fiscalStart]) => {
      const period = resolvePeriod(sp.from, sp.to, sp.period, "all", now, fiscalStart);
      const where = {
        date: { gte: period.from, lte: period.to },
        // The memo, or the bank's words for an entry booked from a feed (A5-19).
        ...(q
          ? {
              OR: [
                { memo: { contains: likeText(q), mode: "insensitive" as const } },
                { transaction: { description: { contains: likeText(q), mode: "insensitive" as const } } },
              ],
            }
          : {}),
      };
      return Promise.all([
        period,
        db.journalEntry.count({ where }),
        db.journalLine.aggregate({ _sum: { debitCents: true, creditCents: true }, where: { journalEntry: where } }),
        db.journalEntry.findMany({
          where,
          orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE + 1,
          select: {
            id: true,
            date: true,
            memo: true,
            reversesId: true,
            clientReference: true,
            lines: {
              select: {
                id: true,
                debitCents: true,
                creditCents: true,
                account: { select: { code: true, name: true, type: true } },
              },
              orderBy: [{ debitCents: "desc" }, { creditCents: "asc" }],
            },
            transaction: { select: { source: true, isPending: true, transferPairId: true, _count: { select: { notes: true } } } },
            reversedBy: { select: { id: true } },
          },
        }),
      ]);
    }),
  ]);
  // Already read for the period above: once per render (lib/settings.ts).
  const fiscalStart = await fiscalStartMonth(db);
  const hasMore = rows.length > PAGE_SIZE;
  const entries = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
  const debitTotal = Number(sums._sum.debitCents ?? 0);
  const creditTotal = Number(sums._sum.creditCents ?? 0);
  const clearSearchHref = `/journal?${periodParams(period).toString()}`;
  const pageHref = (p: number) => {
    const params = periodParams(period);
    if (q) params.set("q", q);
    if (p > 1) params.set("page", String(p));
    return `/journal?${params.toString()}`;
  };

  return (
    <div>
      <PageHeader
        title="Journal"
        subtitle={`${total.toLocaleString("en-US")} ${total === 1 ? "entry" : "entries"} · ${period.label} · ${formatUSD(debitTotal)} debits = ${formatUSD(creditTotal)} credits`}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Search q={q ?? ""} label="Search memos and descriptions" />
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            <ExportButton report="journal" workspaceId={workspace.id} from={period.from} to={period.to} />
            <NewEntryButton accounts={accounts.map(accountOption)} />
          </div>
        }
      />

      <ReportIntro>
        Every entry in the books as its debits and credits — what the reports
        are summed from. Bank transactions are booked here automatically;
        &ldquo;New entry&rdquo; is for what no bank feed carries: opening
        balances, a SAFE converting to stock, a correction.
      </ReportIntro>

      {entries.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookOpen />
              </EmptyMedia>
              {q ? (
                <>
                  <EmptyTitle>No entries match &ldquo;{q}&rdquo;</EmptyTitle>
                  <EmptyDescription>
                    <Link href={clearSearchHref}>Clear the search</Link>
                  </EmptyDescription>
                </>
              ) : period.presetId !== "all" ? (
                <>
                  <EmptyTitle>No entries in {period.label}</EmptyTitle>
                  <EmptyDescription>
                    <Link href="/journal?period=all">See every entry</Link>
                  </EmptyDescription>
                </>
              ) : (
                <>
                  <EmptyTitle>No journal entries yet</EmptyTitle>
                  <EmptyDescription>
                    Connect a bank in <Link href="/integrations">Integrations</Link>, or post the first entry by hand.
                  </EmptyDescription>
                </>
              )}
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Journal entries">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} w-28 pl-4`}>Date</TableHead>
                <TableHead className={HEAD}>Account</TableHead>
                <TableHead className={`${HEAD} w-32 text-right`}>Debit</TableHead>
                <TableHead className={`${HEAD} w-32 text-right`}>Credit</TableHead>
                <TableHead className="w-10 pr-4">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            {/* One <tbody> per entry: its lines hover together, and the
                border between bodies separates entries. */}
            {entries.map((e) => {
              const fallbackLabel = sourceLabel(e.transaction?.source);
              const alreadyReversed = !!e.reversedBy;
              const isReversal = !!e.reversesId;
              // A closing entry booked by hand (or its reversal): the statements
              // close each year themselves and leave it out.
              const isClosing = closing.has(e.id);
              const closesTwice = !isClosing && closesTheYearAgain(e, fiscalStart);
              const locked = isLocked(e.date, lockedThrough);
              // Pending charges are replaced when they settle; edits to them
              // are refused server-side too (H5).
              const editable = !locked && !e.transaction?.isPending;
              return (
                <TableBody
                  key={e.id}
                  className="group border-b transition-colors last:border-b-0 hover:bg-muted/50"
                >
                  {e.lines.map((l, i) => {
                    const isFirst = i === 0;
                    return (
                      <TableRow key={l.id} className="border-b-0 hover:bg-transparent">
                        <TableCell className="py-1.5 pl-4 align-top">
                          {isFirst && (
                            <>
                              <div className="flex items-center gap-1.5">
                                {formatDate(new Date(e.date))}
                                {locked && <Lock className="size-3 text-muted-foreground" aria-label="Closed period" />}
                                {alreadyReversed && <Badge variant="outline">Reversed</Badge>}
                                {isReversal && <Badge variant="warning">Reversal</Badge>}
                                {/* A title on a badge reached neither the keyboard, a
                                    screen reader nor a phone: a tooltip on a button,
                                    the explanation in its name, as on Transactions (R-L91). */}
                                {closesTwice && (
                                  <Explained
                                    badge={<Badge variant="warning">Closes the year twice</Badge>}
                                    text="The statements already close each year. Book the equity move as an entry of its own, and this one is left out of them."
                                  />
                                )}
                                {isClosing && (
                                  <Explained
                                    badge={<Badge variant="outline">Closing entry · not in the statements</Badge>}
                                    text="The statements close each year themselves, so they leave this entry out."
                                  />
                                )}
                              </div>
                              <div className="max-w-44 truncate text-xs text-muted-foreground" title={e.memo ?? fallbackLabel}>
                                {e.memo ?? fallbackLabel}
                              </div>
                            </>
                          )}
                        </TableCell>
                        <TableCell className="py-1.5 align-top">
                          <span className="mr-2 text-muted-foreground">{l.account.code}</span>
                          <span className={l.debitCents > 0 ? undefined : "pl-3"}>
                            {l.account.name}
                          </span>
                        </TableCell>
                        <TableCell className="py-1.5 text-right font-mono align-top">
                          {l.debitCents > 0 ? formatUSD(l.debitCents) : ""}
                        </TableCell>
                        <TableCell className="py-1.5 text-right font-mono align-top">
                          {l.creditCents > 0 ? formatUSD(l.creditCents) : ""}
                        </TableCell>
                        <TableCell className="py-1.5 pr-4 text-right font-mono align-top">
                          {isFirst && editable && (
                            <EntryActions
                              entryId={e.id}
                              memo={e.memo}
                              alreadyReversed={alreadyReversed}
                              isReversal={isReversal}
                              isTransfer={!!e.transaction?.transferPairId}
                              notes={e.transaction?._count.notes}
                              canRecur={canRecur(e)}
                              // Date and amount too: a payee's rows share its words,
                              // and every hand-written one is "Manual".
                              label={`${e.memo ?? fallbackLabel}, ${formatDate(new Date(e.date))}, ${formatUSD(e.lines.reduce((n, x) => n + x.debitCents, 0))}`}
                            />
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              );
            })}
          </Table>
        </Card>
      )}
      <Pager page={page} hasMore={hasMore} href={pageHref} />
    </div>
  );
}

/**
 * A hand-typed closing entry that also moves other equity (the 3950 clean-up
 * folded in): it can't be left out of the statements whole without dropping
 * that move, so it counts — and closes the year a second time. Said on the
 * row rather than guessed at (lib/balances.ts, re-sweep #6).
 */
function closesTheYearAgain(
  e: {
    date: Date;
    reversesId: string | null;
    clientReference: string | null;
    transaction: unknown;
    lines: Array<{ debitCents: number; creditCents: number; account: { code: string; type: string } }>;
  },
  /** The month the fiscal year starts in (lib/settings.ts → fiscalStartMonth). */
  fiscalStart: number
): boolean {
  // The fiscal year's edge, as lib/balances.ts → CLOSING_ENTRIES reads it: the
  // year's first day, or the day before it (Jan 1 or Dec 31 on a calendar year).
  const startsYear = (d: Date) => d.getUTCDate() === 1 && d.getUTCMonth() === fiscalStart - 1;
  const onEdge = startsYear(e.date) || startsYear(new Date(e.date.getTime() + 86_400_000));
  const pnl = (t: string) => t === "INCOME" || t === "EXPENSE";
  const moved = e.lines.filter((l) => l.debitCents > 0 || l.creditCents > 0);
  return (
    onEdge &&
    !e.transaction &&
    !e.reversesId &&
    !e.clientReference?.startsWith(RECLASS_PREFIX) &&
    moved.some((l) => l.account.code === RETAINED_EARNINGS_CODE) &&
    moved.some((l) => pnl(l.account.type)) &&
    moved.some((l) => l.account.code !== RETAINED_EARNINGS_CODE && l.account.type === "EQUITY") &&
    moved.every((l) => pnl(l.account.type) || l.account.type === "EQUITY")
  );
}

/** A badge whose explanation is a tooltip on focus or hover, and part of its name (R-L91). */
function Explained({ badge, text }: { badge: React.ReactNode; text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="inline-flex rounded-sm">
          {badge}
          <span className="sr-only">: {text}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{text}</TooltipContent>
    </Tooltip>
  );
}
