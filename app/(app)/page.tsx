import { headers } from "next/headers";
import Money from "@/components/Money";
import Link from "next/link";
import { ArrowRight, PenLine } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import StatCard from "@/components/StatCard";
import BankLogo, { BANK_LABEL } from "@/components/BankLogo";
import MonthlyFlow from "@/components/charts/MonthlyFlow";
import CashHero from "@/components/overview/CashHero";
import SetupView from "@/components/overview/SetupView";
import FinishSetup from "@/components/overview/FinishSetup";
import SyncNow from "@/components/overview/SyncNow";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { requireWorkspace } from "@/lib/auth/workspace";
import { BRAND } from "@/lib/brand";
import { formatUSD } from "@/lib/money";
import { addDays, DAY_MS, endOfDay, formatAgo, formatDate, formatMonthYear, formatMonthLong, formatMonthThrough, toInputDate, zonedNow } from "@/lib/period";
import { companyTimeZone } from "@/lib/settings";
import { bankOfSource, isCategoryType, isBalanceSheetType, pickBankLine } from "@/lib/accounts";
import { overviewFigures, transactionsToReview } from "@/lib/overview";
import { reconciliation } from "@/lib/reconcile";
import { overviewSetup, unfinishedSetup, type BankConnection } from "@/lib/setup";
import SyncWatcher from "@/components/SyncWatcher";
import { cashByMonth, monthlyFlow } from "@/lib/timeseries";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";
import { displayCents } from "@/lib/feedSigns";
import { sourceLabel } from "@/lib/types";
import { mcpEndpoint } from "@/lib/mcp/endpoint";

export const dynamic = "force-dynamic";

export const metadata = { title: "Overview" };

// Two pages in one. A company with nothing booked gets the setup checklist
// (components/overview/SetupView.tsx); one with books gets the dashboard. The
// first journal entry, from a sync or by hand, is the switch.
export default async function Overview() {
  const { db, workspace, role, session } = await requireWorkspace();
  const now = new Date();
  // Setup with the first-entry check, not after it: both pages need it, and it
  // was a round trip of its own on each (R-M66).
  const [setup, timeZone] = await Promise.all([overviewSetup(db, now), companyTimeZone(db)]);
  // "This month" and "last month" as the company's calendar has them (A6-19);
  // `now` stays the instant, for "synced 5 min ago".
  const today = zonedNow(timeZone, now);

  if (!setup.booked) {
    const { status, syncing } = setup;
    const firstName = session.name?.trim().split(/\s+/)[0];
    return (
      <div>
        {/* A first import running: this page becomes the dashboard when it lands. */}
        <SyncWatcher active={syncing} workspaceId={workspace.id} />
        <PageHeader
          title={`Welcome to ${BRAND.name}${firstName ? `, ${firstName}` : ""}`}
          subtitle="Connect a bank, and this page becomes your cash, burn and runway."
        />
        <SetupView
          workspaceId={workspace.id}
          companyName={workspace.name}
          isOwner={role === "OWNER"}
          status={status}
          mcpUrl={mcpEndpoint(await headers())}
        />
      </div>
    );
  }

  // The headline figures come from lib/overview.ts — the MCP tool reads the
  // same ones, so an assistant and this page can't disagree.
  const { banks, syncing } = setup;
  // In three turns, not all at once: together they asked for more connections
  // than the pool has, and every other company's page waited behind this one.
  const figures = await overviewFigures(db, today);
  const [recent, flow, cash, review] = await Promise.all([
    db.transaction.findMany({
      // Nothing dated past today at the top of "recent" (A6-18).
      where: { AND: [VISIBLE_TRANSACTIONS, { date: { lte: endOfDay(today) } }] },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      take: 6,
      select: {
        id: true,
        date: true,
        description: true,
        amountCents: true,
        source: true,
        isPending: true,
        journalEntry: {
          select: {
            lines: {
              select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, name: true, type: true, isCash: true } } },
            },
          },
        },
      },
    }),
    monthlyFlow(db, today),
    cashByMonth(db, today),
    // Through the company's today, not UTC's (R-M17).
    transactionsToReview(db, today),
  ]);
  const recon = await reconciliation(db);
  const finish = unfinishedSetup(setup, { cashBanks: figures.banks.length, recon, isOwner: role === "OWNER" });
  // Banks whose own balance the books disagree with (lib/reconcile.ts): cash and
  // runway are only as good as that match (sweep S9).
  const mismatches = recon.filter((r) => r.differenceCents !== null && r.differenceCents !== 0);
  const { monthIncomeTotal, monthExpenseTotal, topExpensesThisMonth, revenue30 } = figures;
  const lastMonthLabel = formatMonthYear(figures.lastMonthStart);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        subtitle={<FeedStatus banks={banks} isOwner={role === "OWNER"} now={now} syncing={syncing} workspaceId={workspace.id} />}
        actions={banks.length > 0 && <SyncNow workspaceId={workspace.id} />}
      />

      <FinishSetup workspaceId={workspace.id} items={finish} />

      <CashHero
        cash={figures.cashOnHand}
        banks={figures.banks}
        fxNote={figures.fxNote}
        currentLiabilities={figures.currentLiabilities}
        series={cash}
        runway={figures.runway}
        netRunway={figures.netRunway}
        burn={figures.burnRate}
        netBurn={figures.netBurnRate}
        burnLabel={lastMonthLabel}
        cardOwed={figures.cardOwed}
        average={figures.runwayAverage}
        mismatches={mismatches}
        unpaidCard={figures.unpaidCard}
        foundersOverpaid={figures.foundersOverpaid}
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <ProfitTile income={monthIncomeTotal} expense={monthExpenseTotal} waiting={figures.monthUncategorized} monthLabel={formatMonthYear(today)} />
        <BurnTile
          thisMonth={figures.monthBurn}
          thisMonthLabel={formatMonthYear(today)}
          sameDays={figures.lastMonthToDateBurn}
          sameDaysLabel={formatMonthThrough(figures.lastMonthToDateEnd)}
          lastMonth={figures.lastMonthBurn}
          lastMonthLabel={lastMonthLabel}
        />
        <KPI
          label="Revenue · 30 days"
          value={<Money cents={revenue30} />}
          sub="Sales only. Loans and money put in aren't counted."
          tone={revenue30 > 0 ? "positive" : undefined}
          // The window the figure is, not the P&L's year-to-date default (A6-20).
          // The figure counts from 30 days ago to the moment, and entries sit on
          // midnight: its first whole day is 29 days back.
          href={`/reports/pnl?from=${toInputDate(addDays(today, -29))}&to=${toInputDate(today)}`}
        />
        <ReviewTile count={review} />
      </div>

      <MonthlyFlow data={flow} />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="border-b py-4">
            <CardTitle as="h2">{`Top expenses · ${formatMonthLong(today)}`}</CardTitle>
            <CardDescription>
              <span className="font-mono"><Money cents={monthExpenseTotal} /></span> spent so far this month
            </CardDescription>
          </CardHeader>
          {topExpensesThisMonth.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>Nothing spent yet this month.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="divide-y">
              {topExpensesThisMonth.map((b) => {
                const pct = monthExpenseTotal > 0 ? b.signedCents / monthExpenseTotal : 0;
                // Over 100% when a refund elsewhere nets the month below this one account.
                const bar = Math.min(1, pct);
                return (
                  <li key={b.id} className="px-4 py-3">
                    <div className="flex items-baseline gap-4">
                      <Link
                        href={`/accounts/${b.id}?period=month`}
                        className="min-w-0 flex-1 truncate hover:underline"
                      >
                        {b.name}
                      </Link>
                      <span className="text-xs text-muted-foreground">{(pct * 100).toFixed(0)}%</span>
                      <span className="w-28 text-right font-mono"><Money cents={b.signedCents} /></span>
                    </div>
                    {/* Its share of the month's spend; the percentage beside the name says it in figures. */}
                    <div aria-hidden className="mt-2 h-1 bg-muted">
                      <div className="h-full bg-muted-foreground/70" style={{ width: `${bar * 100}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="border-b py-4">
            <CardTitle as="h2">Recent activity</CardTitle>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/transactions">
                  All transactions
                  <ArrowRight data-icon="inline-end" />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          {recent.length > 0 ? (
            <Table aria-label="Recent activity">
              {/* The columns' names, for a screen reader moving through the cells
                  (R-L92). The header row stays in the table, at no height, with
                  only its words hidden: sr-only on the thead itself took it out
                  of the table's structure, and the names with it. */}
              <TableHeader className="[&_tr]:border-0">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="h-0 p-0"><span className="sr-only">Source</span></TableHead>
                  <TableHead className="h-0 p-0"><span className="sr-only">Transaction</span></TableHead>
                  <TableHead className="h-0 p-0"><span className="sr-only">Amount</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recent.map((t) => {
                  const lines = (t.journalEntry?.lines ?? []).map((l) => ({
                    ...l,
                    debitCents: Number(l.debitCents),
                    creditCents: Number(l.creditCents),
                  }));
                  const catLine = lines.find((l) => isCategoryType(l.account.type));
                  // The bank side as the Transactions page finds it, not "the
                  // first balance-sheet line" — a Meow card paydown's first is
                  // 2000 Brex Card (S49, the C2 lesson).
                  const acctLine = pickBankLine(t.source, lines, t.amountCents);
                  const contras = lines.filter(
                    (l) => isBalanceSheetType(l.account.type) && l.id !== acctLine?.id
                  );
                  const categoryText =
                    catLine?.account.name ??
                    (contras.length > 0
                      ? contras.map((c) => c.account.name).join(", ")
                      : "—");
                  // Card rows are signed the other way round (lib/feedBooking.ts).
                  const amount = displayCents(t.source, t.amountCents);
                  const bank = bankOfSource(t.source);
                  return (
                    <TableRow key={t.id}>
                      <TableCell className="w-10 pl-4">
                        {bank ? (
                          <BankLogo target={bank} className="size-6" />
                        ) : (
                          <span className="flex size-6 items-center justify-center bg-muted text-muted-foreground">
                            <PenLine className="size-3.5" aria-hidden />
                          </span>
                        )}
                        <span className="sr-only">{sourceLabel(t.source)}</span>
                      </TableCell>
                      <TableCell className="w-full max-w-0">
                        <div className="truncate" title={t.description}>
                          {t.description}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {formatDate(new Date(t.date))} · {t.isPending ? "Pending · " : ""}
                          {categoryText}
                        </div>
                      </TableCell>
                      <TableCell className={cn("pr-4 text-right font-mono", amount > 0 && "text-positive")}>
                        {formatUSD(amount, { signed: "always" })}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>
                  Only journal entries so far. Bank transactions show up here once a bank syncs.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </Card>
      </div>
    </div>
  );
}

// What's left for a person, linking to the Transactions view that lists it.
// The same count as that view's tab and the MCP tool (transactionsToReview).
function ReviewTile({ count }: { count: number }) {
  return count > 0 ? (
    <KPI
      label="To review"
      value={count.toLocaleString("en-US")}
      sub={`${count === 1 ? "Transaction" : "Transactions"} waiting for a category`}
      tone="warning"
      href="/transactions?status=review"
    />
  ) : (
    <KPI label="To review" value="0" sub="Nothing waiting for a category" tone="positive" href="/transactions" />
  );
}

// Each connected bank and when it last synced: green within a day (feeds run
// every 12 hours), a warning past that or before a first sync, and red with
// the reason when its last sync went wrong — a revoked token used to read as
// "synced 3 days ago" while the figures went stale (S46). The words say it
// too, so the dot is never the only signal.
function FeedStatus({
  banks,
  isOwner,
  now,
  syncing,
  workspaceId,
}: {
  banks: BankConnection[];
  isOwner: boolean;
  now: Date;
  syncing: boolean;
  workspaceId: string;
}) {
  if (banks.length === 0) {
    return (
      <span>
        No bank connected.{" "}
        {isOwner ? (
          <Link href="/integrations" className="underline underline-offset-2 hover:text-foreground">
            Connect one
          </Link>
        ) : (
          "An owner can connect one in Integrations."
        )}
      </span>
    );
  }
  return (
    <span className="flex flex-wrap gap-x-5 gap-y-1">
      <SyncWatcher active={syncing} workspaceId={workspaceId} />
      {/* Always there, empty until a sync runs, so the words arriving are
          announced: a live region must exist before its text changes. */}
      <span role="status" className={syncing ? "text-foreground" : "sr-only"}>
        {syncing ? "Syncing…" : ""}
      </span>
      {banks.map((b) => {
        const fresh = b.lastSyncAt !== null && now.getTime() - b.lastSyncAt.getTime() < DAY_MS;
        const failing = !!b.lastError;
        return (
          <Link
            key={b.target}
            href="/integrations"
            title={b.lastError ?? undefined}
            className="inline-flex items-center gap-1.5 hover:text-foreground"
          >
            <span
              aria-hidden
              className={cn("size-1.5 rounded-full", failing ? "bg-negative" : fresh ? "bg-positive" : "bg-warning")}
            />
            <BankLogo target={b.target} className="size-4" />
            <span className="text-foreground">{BANK_LABEL[b.target]}</span>
            {failing ? (
              <span className="text-negative">last sync had a problem — see Integrations</span>
            ) : b.lastSyncAt ? (
              `synced ${formatAgo(b.lastSyncAt, now)}`
            ) : (
              "not synced yet"
            )}
          </Link>
        );
      })}
    </span>
  );
}

// A KPI card that links through to the report behind the figure.
function KpiLink({
  href,
  label,
  value,
  children,
}: {
  href: string;
  label: string;
  value: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      // The global solid outline is the focus cue (M47); a 50 % ring was 1.85:1.
      className="group/kpi block"
    >
      <StatCard
        label={label}
        value={value}
        className="h-full transition-shadow group-hover/kpi:ring-foreground/20"
      >
        {children}
      </StatCard>
    </Link>
  );
}

function KPI({
  label,
  value,
  sub,
  tone,
  href,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
  tone?: "positive" | "negative" | "warning";
  href: string;
}) {
  const toneClass =
    tone === "positive"
      ? "text-positive"
      : tone === "negative"
        ? "text-negative"
        : tone === "warning"
          ? "text-warning"
          : undefined;
  return (
    <KpiLink href={href} label={label} value={<span className={toneClass}>{value}</span>}>
      {sub}
    </KpiLink>
  );
}

// The month's profit and the two figures it is the difference of: the same
// three the P&L opens with, so the tile links there.
function ProfitTile({
  income,
  expense,
  waiting,
  monthLabel,
}: {
  income: number;
  expense: number;
  waiting: { in: number; out: number };
  monthLabel: string;
}) {
  const profit = income - expense;
  // A loan or a transfer nobody has filed yet is still counted as income or
  // spending, so the tile says so rather than that it isn't.
  const unsorted = waiting.in !== 0 || waiting.out !== 0;
  return (
    <KpiLink
      href="/reports/pnl?period=month"
      label={`Profit · ${monthLabel} so far`}
      value={
        <span className={cn(profit > 0 ? "text-positive" : profit < 0 ? "text-negative" : undefined)}>
          <Money cents={profit} />
        </span>
      }
    >
      <div className="space-y-0.5">
        <div className="flex justify-between gap-2">
          <span>Money in</span>
          <span className="font-mono"><Money cents={income} /></span>
        </div>
        <div className="flex justify-between gap-2">
          <span>Money out</span>
          <span className="font-mono"><Money cents={expense} /></span>
        </div>
        <p>{unsorted ? "Counts money still waiting for a category." : "Not transfers, loans or an owner’s own money."}</p>
      </div>
    </KpiLink>
  );
}

// Burn tile, the way a cloud bill reads: this month so far, compared with the
// same days of last month — never with all of it, which on the 3rd reads as a
// 90% drop — and last month's whole total beneath, the figure runway is
// computed from. Burn rising is bad (negative), falling is good (positive).
// With nothing booked yet this month there is no comparison: an empty month
// (before the day's first sync) is not a 100% drop.
function BurnTile({
  thisMonth,
  thisMonthLabel,
  sameDays,
  sameDaysLabel,
  lastMonth,
  lastMonthLabel,
}: {
  thisMonth: number;
  thisMonthLabel: string;
  sameDays: number;
  sameDaysLabel: string;
  lastMonth: number;
  lastMonthLabel: string;
}) {
  const deltaPct = thisMonth > 0 && sameDays > 0 ? (thisMonth - sameDays) / sameDays : null;
  const flat = deltaPct !== null && Math.abs(deltaPct) < 0.005;
  const up = deltaPct !== null && deltaPct > 0;

  return (
    <KpiLink
      href="/reports/pnl?period=month"
      label={`Burn · ${thisMonthLabel} so far`}
      value={
        <span className="flex items-baseline gap-2">
          <span><Money cents={thisMonth} /></span>
          {deltaPct !== null && (
            <span
              className={cn(
                "text-xs font-normal tracking-normal",
                flat ? "text-muted-foreground" : up ? "text-negative" : "text-positive"
              )}
            >
              {/* The triangle is read as "black up-pointing triangle"; say the word (A6-29). */}
              {flat ? (
                "flat"
              ) : (
                <>
                  <span aria-hidden>{up ? "▲" : "▼"}</span>
                  <span className="sr-only">{up ? "up" : "down"}</span> {Math.abs(deltaPct * 100).toFixed(0)}%
                </>
              )}
            </span>
          )}
        </span>
      }
    >
      <div className="space-y-0.5">
        <div className="flex justify-between gap-2">
          <span>{sameDaysLabel}</span>
          <span className="font-mono"><Money cents={sameDays} /></span>
        </div>
        <div className="flex justify-between gap-2 text-foreground">
          <span>All of {lastMonthLabel}</span>
          <span className="font-mono font-medium"><Money cents={lastMonth} /></span>
        </div>
      </div>
    </KpiLink>
  );
}
