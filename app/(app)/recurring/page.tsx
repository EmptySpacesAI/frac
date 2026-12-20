import Link from "next/link";
import { Pencil, Plus, Repeat, TriangleAlert } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption, isCashAccount } from "@/lib/accounts";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { booksLockedThrough } from "@/lib/lock";
import { formatUSD } from "@/lib/money";
import { formatDate, toInputDate } from "@/lib/period";
import { scheduleLabel } from "@/lib/recurrence";
import { recurringFrom, recurringStandings, type Recurring } from "@/lib/recurring";
import { single } from "@/lib/searchParams";
import { BookButton, RemoveButton, SkipButton } from "./RecurringButtons";
import RecurringDialog, { type RecurringDraft } from "./RecurringDialog";

export const dynamic = "force-dynamic";

export const metadata = { title: "Recurring" };

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

/** "Rent, from Harbor Credit Union", or the accounts a journal entry is on. */
function accountsOf(r: Recurring): string {
  if (!r.direction) return `Journal entry: ${r.lines.map((l) => l.account.name).join(", ")}`;
  const through = r.lines.find((l) => (r.direction === "OUT" ? l.creditCents : l.debitCents) > 0);
  const parts = r.lines.filter((l) => l !== through).map((l) => l.account.name);
  return `${parts.join(", ")}, ${r.direction === "OUT" ? "from" : "into"} ${through?.account.name}`;
}

export default async function RecurringPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const { from } = single(await searchParams);
  const canEdit = role !== "VIEWER";
  const today = await companyToday(db);
  const [standings, accounts, lockedThrough, source] = await Promise.all([
    recurringStandings(db, today),
    db.account.findMany({ where: { isArchived: false, currency: "USD" }, orderBy: { code: "asc" } }),
    booksLockedThrough(db, { view: true }),
    from && canEdit ? recurringFrom(db, from) : null,
  ]);
  const due = standings
    .flatMap((s) => s.due.map((d) => ({ ...s, ...d, key: `${s.recurring.id}:${toInputDate(d.date)}` })))
    .sort((a, b) => a.date.getTime() - b.date.getTime());

  const form = {
    workspaceId: workspace.id,
    accounts: accounts.map(accountOption),
    funds: accounts.filter((a) => (a.type === "ASSET" && isCashAccount(a)) || a.type === "LIABILITY").map(accountOption),
    today: toInputDate(today),
    closedThrough: lockedThrough && toInputDate(lockedThrough),
  };
  const draft: RecurringDraft | undefined = source?.ok ? { ...source.draft, fromEntryId: from } : undefined;
  const add = canEdit && (
    <RecurringDialog key={draft?.fromEntryId ?? "new"} {...form} draft={draft} startOpen={!!draft}>
      <Button>
        <Plus />
        Add recurring entry
      </Button>
    </RecurringDialog>
  );

  return (
    <div>
      <PageHeader title="Recurring" subtitle={standings.length ? `${standings.filter((s) => s.next || s.due.length).length} running` : undefined} actions={standings.length ? add : undefined} />
      <ReportIntro>
        What the books need again and again: rent paid from a bank that isn&apos;t connected, a month-end entry. Each one is
        booked on its day, or waits here for you. A connected bank sends its own payments, so those don&apos;t belong here: give
        them a <Link href="/rules">rule</Link> instead.
      </ReportIntro>

      {source && !source.ok && (
        <Alert className="mb-6">
          <TriangleAlert />
          <AlertTitle>That one can&apos;t be made recurring</AlertTitle>
          <AlertDescription>{source.error}</AlertDescription>
        </Alert>
      )}

      {due.length > 0 && (
        <Card className="mb-6 gap-0 overflow-hidden py-0">
          <CardHeader className="gap-1 border-b bg-muted/50 px-4 py-3 [.border-b]:pb-3">
            <CardTitle as="h2" className="text-sm">
              Due and not booked
            </CardTitle>
            <CardDescription>Each is dated the day it was due.</CardDescription>
          </CardHeader>
          <CardContent className="px-0">
            <ul className="divide-y" aria-label="Due and not booked">
              {due.map((d) => {
                const { id, name, auto } = d.recurring;
                const label = `${name}, ${formatDate(d.date)}`;
                const why = d.problem ?? (d.closed && lockedThrough ? `The books are closed through ${formatDate(lockedThrough)}. Reopen them on the Year-end page to book it, or skip it.` : d.inBooks ? "One like it is in the books already around that day. Skip it if that is this one, or book it if this is another." : auto ? "It books itself at the next sync, within a day." : null);
                return (
                  <li key={d.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                    <div className="min-w-0 flex-1 basis-56">
                      <div className="font-medium">{name}</div>
                      <div className="text-xs text-muted-foreground">
                        {formatDate(d.date)}
                        {why && <span className={d.problem || d.closed || d.inBooks ? "text-warning" : undefined}> · {why}</span>}
                      </div>
                    </div>
                    <span className="font-mono tabular-nums">
                      <Money cents={d.amountCents} />
                    </span>
                    {canEdit && (
                      <div className="flex items-center gap-1">
                        <SkipButton id={id} date={toInputDate(d.date)} label={label} />
                        {!d.problem && !d.closed && <BookButton id={id} date={toInputDate(d.date)} label={label} />}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {standings.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Repeat />
              </EmptyMedia>
              <EmptyTitle>Nothing recurring yet</EmptyTitle>
              <EmptyDescription>Write it once here, or open the menu on an entry you wrote by hand and choose Make it recurring.</EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Recurring entries">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Entry</TableHead>
                <TableHead className={HEAD}>How often</TableHead>
                <TableHead className={HEAD}>Next</TableHead>
                <TableHead className={`${HEAD} text-right`}>Amount</TableHead>
                <TableHead className="w-20 pr-4">
                  <span className="sr-only">Change</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {standings.map(({ recurring: r, ...s }) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-4">
                    <Link href={`/journal?${new URLSearchParams({ period: "all", q: r.name })}`} className="font-medium hover:underline">
                      {r.name}
                    </Link>
                    <div className="max-w-80 truncate text-xs text-muted-foreground" title={accountsOf(r)}>
                      {accountsOf(r)}
                    </div>
                    {s.problem && (
                      <Badge variant="warning" className="mt-1">
                        Can&apos;t be booked
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {scheduleLabel(r)}
                    <div className="text-xs text-muted-foreground">{r.auto ? "Books by itself" : "Waits for you"}</div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {s.next ? formatDate(s.next) : "Ended"}
                    {s.next && r.lastOn && <div className="text-xs">until {formatDate(r.lastOn)}</div>}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    <Money cents={s.amountCents} />
                  </TableCell>
                  <TableCell className="pr-4">
                    {canEdit && (
                      <div className="flex justify-end">
                        <RecurringDialog
                          {...form}
                          draft={{
                            id: r.id,
                            name: r.name,
                            direction: r.direction,
                            auto: r.auto,
                            frequency: r.frequency,
                            firstOn: r.firstOn,
                            lastOn: r.lastOn,
                            monthEnd: r.monthEnd,
                            handledThrough: r.handledThrough,
                            waiting: r.waiting,
                            lines: r.lines.map(({ accountId, debitCents, creditCents, memo }) => ({ accountId, debitCents, creditCents, memo })),
                          }}
                        >
                          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Edit ${r.name}, ${formatUSD(s.amountCents)}`}>
                            <Pencil />
                          </Button>
                        </RecurringDialog>
                        <RemoveButton id={r.id} name={r.name} />
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
