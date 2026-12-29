import { Fragment } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, PenLine } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { COLUMN_HEAD, LAST_ROW_RULED_HEAVY, ROW, SECTION_HEAD, SECTION_ROW } from "../statementTable";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { requireWorkspace } from "@/lib/auth/workspace";
import { budgetMonth, budgetReport, budgetYears, type BudgetFigures, type BudgetReport, type BudgetRow } from "@/lib/budget";
import { companyNow } from "@/lib/companyClock";
import { fiscalYearLabel } from "@/lib/fiscalYear";
import { formatUSD } from "@/lib/money";
import { formatMonthLong, monthKey, toInputDate } from "@/lib/period";
import { single } from "@/lib/searchParams";
import { fiscalStartMonth } from "@/lib/settings";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

export const metadata = { title: "Budget" };

type SP = Promise<{ month?: string }>;

// Budget beside actual (lib/budget.ts): one month, and the fiscal year through it.
export default async function BudgetPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace, role } = await requireWorkspace();
  const sp = single(await searchParams);
  const [now, fiscalStart, first] = await Promise.all([
    companyNow(db),
    fiscalStartMonth(db),
    db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } }),
  ]);
  const { month, previous, next } = budgetMonth(sp.month, now, fiscalStart, first?.date ?? null);
  const report = await budgetReport(db, month, fiscalStart);
  const yearName = fiscalYearLabel(report.year, fiscalStart);
  const running = monthKey(month) === monthKey(now);
  const canEdit = role !== "VIEWER" && budgetYears(now, fiscalStart).includes(report.year);
  const step = (d: Date | null, label: string, icon: React.ReactNode) =>
    d ? (
      <Button variant="outline" size="icon-sm" asChild>
        <Link href={`/reports/budget?month=${monthKey(d)}`} aria-label={`${label}: ${formatMonthLong(d)}`}>
          {icon}
        </Link>
      </Button>
    ) : (
      <Button variant="outline" size="icon-sm" disabled aria-label={label}>
        {icon}
      </Button>
    );

  return (
    <div>
      <PageHeader
        title="Budget"
        subtitle={`${formatMonthLong(month)}${running ? " so far" : ""} · ${yearName} through it`}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <nav aria-label="Month" className="flex items-center gap-1">
              {step(previous, "Previous month", <ChevronLeft />)}
              {step(next, "Next month", <ChevronRight />)}
            </nav>
            {report.hasBudget && <ExportButton report="budget" workspaceId={workspace.id} from={report.month.from} to={report.month.to} />}
            {report.hasBudget && canEdit && (
              <Button variant="outline" size="sm" asChild>
                <Link href={`/reports/budget/edit?year=${report.year}`}>
                  <PenLine />
                  Edit the {yearName} budget
                </Link>
              </Button>
            )}
          </div>
        }
      />

      <ReportIntro>
        What you planned to earn and spend, beside what happened. Each account has one amount a month for the whole
        fiscal year. The actuals are the profit &amp; loss&rsquo;s.
      </ReportIntro>

      {report.hasBudget ? (
        <BudgetTable report={report} running={running} yearName={yearName} />
      ) : (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No budget for {yearName}</EmptyTitle>
              <EmptyDescription>
                {canEdit
                  ? "Start from what each account came to last year, change what will be different, and save."
                  : role === "VIEWER"
                    ? "Nobody has written one yet."
                    : "That year is over, so there is none to write."}
              </EmptyDescription>
            </EmptyHeader>
            {canEdit && (
              <EmptyContent>
                <Button asChild>
                  <Link href={`/reports/budget/edit?year=${report.year}`}>Write the {yearName} budget</Link>
                </Button>
              </EmptyContent>
            )}
          </Empty>
        </Card>
      )}
      {report.hasBudget && running && (
        <p className="mt-3 text-xs text-muted-foreground">
          {formatMonthLong(month)} isn&rsquo;t over: its budget is the whole month&rsquo;s, and the actuals are what is booked so far.
        </p>
      )}
    </div>
  );
}

function BudgetTable({ report, running, yearName }: { report: BudgetReport; running: boolean; yearName: string }) {
  const period = `from=${toInputDate(report.yearToDate.from)}&to=${toInputDate(report.yearToDate.to)}`;
  const cell = "py-1.5 text-right font-mono";
  const figure = (v: number) => <TableCell className={cn(cell, v === 0 && "text-muted-foreground")}>{v === 0 ? "—" : <Money cents={v} />}</TableCell>;
  // Coloured by whether it is good news: income over its budget, or spending under it.
  // An account with no budget has no difference to speak of.
  const difference = (actual: number, budget: number, moreIsGood: boolean) => {
    const diff = actual - budget;
    const tone = diff === 0 ? "text-muted-foreground" : diff > 0 === moreIsGood ? "text-positive" : "text-negative";
    return <TableCell className={cn(cell, tone)}>{diff === 0 ? "—" : formatUSD(diff, { signed: "always" })}</TableCell>;
  };
  const figures = (v: BudgetFigures, moreIsGood: boolean) => (
    <>
      {figure(v.monthBudget)}
      {figure(v.monthActual)}
      {difference(v.monthActual, v.monthBudget, moreIsGood)}
      {figure(v.yearBudget)}
      {figure(v.yearActual)}
      {difference(v.yearActual, v.yearBudget, moreIsGood)}
    </>
  );
  // A long account name wraps at a phone's width: cut short, two accounts could read the same.
  const rowHead = "sticky left-0 max-w-44 bg-card px-4 py-1.5 font-[weight:inherit] break-words whitespace-normal sm:max-w-none sm:whitespace-nowrap";
  const section = (title: string, rows: BudgetRow[], total: BudgetFigures, moreIsGood: boolean) => (
    <Fragment>
      <TableRow className={SECTION_ROW}>
        <TableHead colSpan={7} scope="colgroup" className={SECTION_HEAD}>
          {title}
        </TableHead>
      </TableRow>
      {rows.map((r) => (
        <TableRow key={r.id} className={cn(ROW, "font-normal")}>
          <TableRowHead className={rowHead}>
            <Link href={`/accounts/${r.id}?${period}`} className="hover:underline">
              <span className="mr-2 text-muted-foreground">{r.code}</span>
              {r.name}
            </Link>
          </TableRowHead>
          {figures(r, moreIsGood)}
        </TableRow>
      ))}
      <TableRow className={cn(ROW, "font-medium")}>
        <TableRowHead className={rowHead}>Total {title.toLowerCase()}</TableRowHead>
        {figures(total, moreIsGood)}
      </TableRow>
    </Fragment>
  );
  const head = cn(COLUMN_HEAD, "px-2 text-right");
  return (
    <Card className="gap-0 overflow-hidden py-0">
      {/* Named, so the table scrolls sideways by keyboard (components/ui/table.tsx). */}
      <Table aria-label="Budget against actual, by account">
        {/* Two rows of headings: only the lower one is ruled off from the figures. */}
        <TableHeader className="[&_tr]:border-b-0 [&_tr:last-child]:border-b">
          <TableRow className="text-xs hover:bg-transparent">
            <TableCell className="sticky left-0 bg-card p-0" />
            <TableHead colSpan={3} scope="colgroup" className="h-auto border-l px-2 pt-2 text-right">
              {formatMonthLong(report.month.from)}
              {running ? " so far" : ""}
            </TableHead>
            <TableHead colSpan={3} scope="colgroup" className="h-auto border-l px-2 pt-2 text-right">
              {yearName}, {report.yearToDate.months} {report.yearToDate.months === 1 ? "month" : "months"}
            </TableHead>
          </TableRow>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className={cn(COLUMN_HEAD, "sticky left-0 bg-card px-4")}>
              Account
            </TableHead>
            {["month", "year"].map((k) => (
              <Fragment key={k}>
                <TableHead scope="col" className={cn(head, "border-l")}>Budget</TableHead>
                <TableHead scope="col" className={head}>Actual</TableHead>
                <TableHead scope="col" className={head}>Difference</TableHead>
              </Fragment>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody className={LAST_ROW_RULED_HEAVY}>
          {section("Income", report.income, report.totalIncome, true)}
          {section("Expense", report.expense, report.totalExpense, false)}
          <TableRow className={cn(ROW, "border-t-2 font-medium")}>
            <TableRowHead className={rowHead}>Net income</TableRowHead>
            {figures(report.net, true)}
          </TableRow>
        </TableBody>
      </Table>
    </Card>
  );
}
