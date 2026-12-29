import Link from "next/link";
import { fiscalStartMonth, mercuryIsLive } from "@/lib/settings";
import { redirect } from "next/navigation";
import { ArrowLeftRight, BookOpen, SearchX } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import PeriodPicker from "@/components/PeriodPicker";
import StatCard from "@/components/StatCard";
import Pager from "@/components/Pager";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import Money from "@/components/Money";
import { ACCOUNT_TYPE_LABEL, accountOption, bankOfAccount, isCashAccount, MERCURY_CHECKING_CODE } from "@/lib/accounts";
import OpeningBalanceButton from "../OpeningBalanceButton";
import ImportStatementButton from "../ImportStatementButton";
import { accountLedger } from "@/lib/reports";
import { formatDate, periodParams, resolvePeriod } from "@/lib/period";
import type { AccountType } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import AccountFilter from "../../transactions/AccountFilter";
import Search from "../../transactions/Search";
import { pageParam, single } from "@/lib/searchParams";
import { companyNow } from "@/lib/companyClock";
import { idleFeedAccountIds } from "@/lib/setup";
import { mayEdit } from "@/lib/roles";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

// Each ledger its own tab title, not "Account ledger" for all of them (D2-22).
export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const { id } = await params;
  const account = await db.account.findUnique({ where: { id }, select: { code: true, name: true } });
  return { title: account ? `${account.code} ${account.name}` : "Account ledger" };
}
type SP = Promise<{ q?: string; from?: string; to?: string; period?: string; page?: string }>;

const HEAD = "text-xs font-medium text-muted-foreground";

// Lines per page, as on /transactions.
// A row is about 10 KB of page, and a small server takes seconds to write 250.
const PAGE_SIZE = 100;

// One account's history: the balance carried in, every line that moved it with
// the balance after it, and the balance carried out — a bank's statement, or
// everything booked to a category. Read-only; the work on those lines is done
// on /transactions?account=, which this links to. /reports/general-ledger is
// this for every account at once; the figures are lib/reports.ts →
// accountLedger, which get_account_ledger renders for the MCP too.
export default async function AccountLedgerPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  const { db, role } = await requireWorkspace();
  // A viewer, the demo's visitor included, reads the ledger: no statement to match or import.
  const canEdit = mayEdit(role);
  const { id } = await params;
  const sp = single(await searchParams);
  // Without NUL bytes: Postgres refuses one in text, and a pasted ?q=%00 was
  // the error page rather than no results.
  const q = sp.q?.replace(/\0/g, "").trim() || undefined;
  const page = pageParam(sp.page);

  // Archived accounts still have a history — the general ledger lists them —
  // so this finds one regardless, and keeps it in the switcher while open.
  // The switcher leaves out what the Transactions filter does: the feed
  // accounts of banks not in use, never booked to (S96) — this one aside.
  const chart = Promise.resolve(db.account.findMany({ where: { OR: [{ isArchived: false }, { id }] }, orderBy: { code: "asc" } }));
  const [now, account, allAccounts, idle] = await Promise.all([
    companyNow(db),
    db.account.findUnique({ where: { id } }),
    chart,
    idleFeedAccountIds(db, chart),
  ]);
  const accounts = allAccounts.filter((a) => a.id === id || !idle.has(a.id));
  // Default to "all", like /transactions: for a bank that makes the closing
  // balance the balance today.
  // The presets on the company's calendar, not the server's (R-M17).
  const period = resolvePeriod(sp.from, sp.to, sp.period, "all", now, await fiscalStartMonth(db));
  // Not in this company: switching company from here lands on the same URL,
  // and the account is the old company's (RLS hides it).
  if (!account) redirect("/accounts");
  const type = account.type as AccountType;
  // Until Mercury feeds it, the seeded 1070 takes statements like any bank.
  const mercuryLive = account.code === MERCURY_CHECKING_CODE ? await mercuryIsLive(db) : undefined;

  const ledger = await accountLedger(db, account, period.from, period.to, {
    q,
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });
  const { openingCents, debitTotal, creditTotal, closingCents, total, hasMore, yearCloses } = ledger;
  // The year ends the period runs over: the closing balance has them in (R-H8).
  const closedYears = yearCloses.map((c) => c.year).join(", ");
  const pnl = type === "INCOME" || type === "EXPENSE";

  const transactionsHref = `/transactions?${periodParams(period).toString()}&account=${account.id}`;
  const pageHref = (n: number) => {
    const p = periodParams(period);
    if (q) p.set("q", q);
    if (n > 1) p.set("page", String(n));
    return `/accounts/${account.id}?${p.toString()}`;
  };

  return (
    <div>
      <PageHeader
        liveSubtitle
        title={`${account.code} ${account.name}`}
        subtitle={
          `${ACCOUNT_TYPE_LABEL[type]}${account.isArchived ? " · archived" : ""} · ` +
          `${total} ${total === 1 ? "entry" : "entries"}${q ? (total === 1 ? " matches" : " match") : ""} · ${period.label}` +
          (account.currency !== "USD" ? ` · balances in USD, ${account.currency} shown beneath` : "")
        }
        actions={
          <>
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            {canEdit && type === "ASSET" && isCashAccount(account) && account.currency === "USD" && !account.isArchived && (
              <OpeningBalanceButton
                accountId={account.id}
                accountName={account.name}
                mercuryNotYetConnected={account.code === MERCURY_CHECKING_CODE && !mercuryLive}
              />
            )}
            {/* A bank with no feed (SVB, Chase…): its statement file (S28). */}
            {canEdit &&
              type === "ASSET" &&
              isCashAccount(account) &&
              account.currency === "USD" &&
              !account.isArchived &&
              bankOfAccount(account.code, { ...account, mercuryLive }) === null && (
                <ImportStatementButton accountId={account.id} accountName={account.name} />
              )}
            <Button variant="outline" asChild>
              <Link href={transactionsHref}>
                <ArrowLeftRight />
                Transactions
              </Link>
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Search q={q ?? ""} label="Search descriptions and memos" />
        <AccountFilter accounts={accounts.map(accountOption)} active={account.id} target="ledger" />
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-4">
        <StatCard label="Opening balance" value={<Money cents={openingCents} />}>
          {pnl ? `This fiscal year, before ${formatDate(period.from)}` : `Before ${formatDate(period.from)}`}
        </StatCard>
        <StatCard label="Total debits" value={formatUSD(debitTotal)} />
        <StatCard label="Total credits" value={formatUSD(creditTotal)} />
        {/* Money, as the opening balance: a negative in parentheses alone was read as positive. */}
        <StatCard label="Closing balance" value={<Money cents={closingCents} />} emphasized>
          {yearCloses.length > 0 &&
            (pnl
              ? `After closing ${closedYears} to 3900 Retained Earnings at year end`
              : `With ${closedYears}'s net income closed in at year end`)}
        </StatCard>
      </div>

      {ledger.lines.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">{q ? <SearchX /> : <BookOpen />}</EmptyMedia>
            {q ? (
              <EmptyTitle>No entries match &ldquo;{q}&rdquo;</EmptyTitle>
            ) : (
              <>
                <EmptyTitle>Nothing booked to this account</EmptyTitle>
                <EmptyDescription>No entry in {period.label} touches it.</EmptyDescription>
              </>
            )}
          </EmptyHeader>
        </Empty>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Ledger lines">
            <TableHeader>
              <TableRow className="bg-muted/50 hover:bg-muted/50">
                <TableHead className={cn(HEAD, "w-32 pl-4")}>Date</TableHead>
                <TableHead className={HEAD}>Memo · contra</TableHead>
                <TableHead className={cn(HEAD, "w-28 text-right")}>Debit</TableHead>
                <TableHead className={cn(HEAD, "w-28 text-right", q && "pr-4")}>Credit</TableHead>
                {!q && <TableHead className={cn(HEAD, "w-32 pr-4 text-right")}>Balance</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {ledger.lines.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="pl-4 align-top">{formatDate(l.date)}</TableCell>
                  <TableCell className="align-top whitespace-normal">
                    <div>{l.memo ?? "—"}</div>
                    {/* Wrapped, not cut short: a title is only there for a mouse. */}
                    <div className="max-w-64 text-xs wrap-break-word text-muted-foreground">{l.contra.map((c) => c.name).join(", ")}</div>
                  </TableCell>
                  <TableCell className="text-right align-top font-mono">
                    {l.debitCents > 0 ? formatUSD(l.debitCents) : ""}
                    <NativeAmount currency={l.nativeCurrency} units={l.nativeDebitCents} rate={l.fxRateToUsd} />
                  </TableCell>
                  <TableCell className={cn("text-right align-top font-mono", q && "pr-4")}>
                    {l.creditCents > 0 ? formatUSD(l.creditCents) : ""}
                    <NativeAmount currency={l.nativeCurrency} units={l.nativeCreditCents} rate={l.fxRateToUsd} />
                  </TableCell>
                  {l.balanceAfter !== null && (
                    <TableCell className="pr-4 text-right align-top font-mono"><Money cents={l.balanceAfter} /></TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <Pager page={page} hasMore={hasMore} href={pageHref} />
    </div>
  );
}

// The original-currency amount for a foreign line. Reports are always in USD —
// this is the amount that actually moved, with the rate it was booked at.
function NativeAmount({
  currency,
  units,
  rate,
}: {
  currency: string | null;
  units: number | null;
  rate: number | null;
}) {
  if (!currency || !units) return null;
  return (
    <div className="mt-0.5 text-xs text-muted-foreground">
      <Money cents={units} currency={currency} />
      {rate ? ` @ ${rate.toFixed(4)}` : ""}
    </div>
  );
}
