import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import { requireWorkspace } from "@/lib/auth/workspace";
import ReportIntro from "@/components/ReportIntro";
import PeriodPicker from "@/components/PeriodPicker";
import StatCard from "@/components/StatCard";
import ReportSection from "@/components/ReportSection";
import ExportButton from "@/components/ExportButton";
import BasisSwitch, { AccrualNote } from "@/components/BasisSwitch";
import { basisOf, type Basis } from "@/lib/accrual";
import { profitAndLoss, profitAndLossByMonth, type MonthlyProfitAndLoss, type MonthlyRow } from "@/lib/reports";
import { formatMonthYear, periodParams, resolvePeriod, type Period } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { cn } from "@/lib/utils";
import { Card, CardFooter } from "@/components/ui/card";
import Link from "next/link";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Profit & loss" };

type SP = Promise<{ from?: string; to?: string; period?: string; view?: string; basis?: string }>;

export default async function PnlPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  // Presets on the company's clock: "this month" at 9 pm in New York on Oct 31 is October (R-M17).
  const period = resolvePeriod(sp.from, sp.to, sp.period, "ytd", await companyNow(db), await fiscalStartMonth(db));
  // A column per month — the investor update and the board deck (S84).
  const byMonth = sp.view === "month";
  const basis = basisOf(sp.basis);

  return (
    <div>
      <PageHeader
        title="Profit & loss"
        subtitle={period.label}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <BasisSwitch basis={basis} path="/reports/pnl" params={{ ...Object.fromEntries(periodParams(period)), ...(byMonth ? { view: "month" } : {}) }} />
            <ViewSwitch period={period} byMonth={byMonth} basis={basis} />
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            <ExportButton
              report={byMonth ? "pnl-by-month" : "pnl"}
              workspaceId={workspace.id}
              from={period.from}
              to={period.to}
              basis={basis}
            />
          </div>
        }
      />

      <ReportIntro>
        What the company earned against what it spent over the period,{" "}
        {basis === "cash" ? "on the day the money moved (cash basis)" : "on the day it was invoiced or billed (accrual basis)"}. Money an owner or an investor puts in, and what an owner draws
        out, is on the balance sheet, not here.
        <AccrualNote basis={basis} />
      </ReportIntro>

      {byMonth ? (
        <ByMonth report={await profitAndLossByMonth(db, period.from, period.to, undefined, basis)} />
      ) : (
        <Total report={await profitAndLoss(db, period.from, period.to, basis)} />
      )}

      <p className="mt-3 text-xs text-muted-foreground">
        Net income shows as current-year earnings on the{" "}
        <Link
          href={basis === "accrual" ? "/reports/balance-sheet?basis=accrual" : "/reports/balance-sheet"}
          className="underline underline-offset-3 hover:text-foreground"
        >
          balance sheet
        </Link>
        ; prior years&rsquo; roll into retained earnings there.
      </p>
    </div>
  );
}

/** "Total" | "By month", as links: the view lives in the URL with the period. */
function ViewSwitch({ period, byMonth, basis }: { period: Period; byMonth: boolean; basis: Basis }) {
  const href = (month: boolean) => {
    const q = periodParams(period);
    if (month) q.set("view", "month");
    if (basis === "accrual") q.set("basis", basis);
    return `/reports/pnl?${q}`;
  };
  const item = (label: string, month: boolean) => (
    <Link
      href={href(month)}
      aria-current={byMonth === month ? "page" : undefined}
      className={cn(
        "px-2.5 py-1 text-sm transition-colors",
        byMonth === month ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
      )}
    >
      {label}
    </Link>
  );
  return (
    <nav aria-label="Profit and loss view" className="flex border">
      {item("Total", false)}
      {item("By month", true)}
    </nav>
  );
}

function Total({ report }: { report: Awaited<ReturnType<typeof profitAndLoss>> }) {
  const { income, expense, totalIncome, totalExpense, netIncome } = report;
  return (
    <>
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Total income" value={<Money cents={totalIncome} />} />
        <StatCard label="Total expense" value={<Money cents={totalExpense} />} />
        <StatCard label="Net income" value={<Money cents={netIncome} />} emphasized />
      </div>

      <Card className="gap-0 overflow-hidden py-0">
        <ReportSection title="Income" rows={income} total={totalIncome} emptyText="No income in this period." />
        <ReportSection
          title="Expense"
          rows={expense}
          total={totalExpense}
          emptyText="No expenses in this period."
          showDivider
        />
        <CardFooter className="justify-between px-4 py-3">
          <span className="font-medium">Net income</span>
          <span className={cn("text-base font-medium font-mono", netIncome >= 0 ? "text-positive" : "text-negative")}>
            <Money cents={netIncome} />
          </span>
        </CardFooter>
      </Card>
    </>
  );
}

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

/** The by-month table: accounts down, months across, a total at the end. */
function ByMonth({ report }: { report: MonthlyProfitAndLoss }) {
  const { months, income, expense, totals, truncated } = report;
  const cellCls = "px-3 py-1.5 text-right font-mono tabular-nums whitespace-nowrap";
  const section = (title: string, rows: MonthlyRow[], monthTotals: number[], label: string) => (
    <>
      <tr className="bg-muted/50">
        <th colSpan={months.length + 2} scope="colgroup" className="px-4 py-2 text-left text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title}
        </th>
      </tr>
      {rows.map((r) => (
        <tr key={r.id} className="border-t">
          <th scope="row" className="sticky left-0 bg-card px-4 py-1.5 text-left font-normal whitespace-nowrap">
            <span className="mr-2 text-muted-foreground">{r.code}</span>
            {r.name}
          </th>
          {r.byMonth.map((v, i) => (
            <td key={i} className={cn(cellCls, v === 0 && "text-muted-foreground")}>
              {v === 0 ? "—" : <Money cents={v} />}
            </td>
          ))}
          <td className={cn(cellCls, "font-medium")}><Money cents={r.total} /></td>
        </tr>
      ))}
      <tr className="border-t font-medium">
        <th scope="row" className="sticky left-0 bg-card px-4 py-1.5 text-left whitespace-nowrap">
          {label}
        </th>
        {monthTotals.map((v, i) => (
          <td key={i} className={cellCls}>
            <Money cents={v} />
          </td>
        ))}
        <td className={cellCls}><Money cents={sum(monthTotals)} /></td>
      </tr>
    </>
  );

  if (income.length === 0 && expense.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing booked in this period.</p>;
  }
  return (
    <>
      {truncated && (
        <p className="mb-3 text-sm text-muted-foreground">
          The last {months.length} months of the period — pick a shorter one to see the rest.
        </p>
      )}
      <Card className="gap-0 overflow-hidden py-0">
        {/* A focusable region, so the months past the edge scroll by keyboard (R-M57);
            the outline inset, as components/ui/table.tsx draws it, since the Card clips. */}
        <div
          className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          tabIndex={0}
          role="region"
          aria-label="Profit and loss by month, scrolls sideways"
        >
          <table className="w-full text-sm">
            <caption className="sr-only">Profit and loss by month</caption>
            <thead>
              <tr className="border-b">
                <th scope="col" className="sticky left-0 bg-card px-4 py-2 text-left text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  Account
                </th>
                {months.map((m) => (
                  <th key={m.toISOString()} scope="col" className="px-3 py-2 text-right text-xs font-medium whitespace-nowrap text-muted-foreground">
                    {formatMonthYear(m)}
                  </th>
                ))}
                <th scope="col" className="px-3 py-2 text-right text-xs font-medium text-muted-foreground">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {section("Income", income, totals.income, "Total income")}
              {section("Expense", expense, totals.expense, "Total expense")}
              <tr className="border-t-2 font-medium">
                <th scope="row" className="sticky left-0 bg-card px-4 py-2 text-left whitespace-nowrap">
                  Net income
                </th>
                {totals.net.map((v, i) => (
                  <td key={i} className={cn(cellCls, "py-2", v >= 0 ? "text-positive" : "text-negative")}>
                    <Money cents={v} />
                  </td>
                ))}
                <td className={cn(cellCls, "py-2", sum(totals.net) >= 0 ? "text-positive" : "text-negative")}>
                  <Money cents={sum(totals.net)} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
