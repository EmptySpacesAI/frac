import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import { requireWorkspace } from "@/lib/auth/workspace";
import ReportIntro from "@/components/ReportIntro";
import PeriodPicker from "@/components/PeriodPicker";
import StatCard from "@/components/StatCard";
import ReportSection from "@/components/ReportSection";
import ExportButton from "@/components/ExportButton";
import { profitAndLoss, profitAndLossByMonth, type ColumnRow, type MonthlyProfitAndLoss } from "@/lib/reports";
import { profitAndLossByLabel, type LabelledProfitAndLoss } from "@/lib/labels";
import { LABEL_WORDS, NO_LABEL } from "@/lib/labelKinds";
import { formatMonthYear, periodParams, resolvePeriod, type Period } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { cn } from "@/lib/utils";
import { Card, CardFooter } from "@/components/ui/card";
import Link from "next/link";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Profit & loss" };

type SP = Promise<{ from?: string; to?: string; period?: string; view?: string }>;

export default async function PnlPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  // Presets on the company's clock: "this month" at 9 pm in New York on Oct 31 is October (R-M17).
  const period = resolvePeriod(sp.from, sp.to, sp.period, "ytd", await companyNow(db), await fiscalStartMonth(db));
  // A column per month — the investor update and the board deck (S84).
  // Or one per class or location (lib/labels.ts).
  const view = VIEWS.find((v) => v.view === sp.view)?.view ?? null;

  return (
    <div>
      <PageHeader
        title="Profit & loss"
        subtitle={period.label}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ViewSwitch period={period} current={view} />
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            <ExportButton
              report={view ? `pnl-by-${view}` : "pnl"}
              workspaceId={workspace.id}
              from={period.from}
              to={period.to}
            />
          </div>
        }
      />

      <ReportIntro>
        What the company earned against what it spent over the period. Cash
        basis. Money an owner or an investor puts in, and what an owner draws
        out, is on the balance sheet, not here.
      </ReportIntro>

      {view === "month" ? (
        <ByMonth report={await profitAndLossByMonth(db, period.from, period.to)} />
      ) : view === "class" ? (
        <ByLabel kind="CLASS" period={period} report={await profitAndLossByLabel(db, period.from, period.to, "CLASS")} />
      ) : view === "location" ? (
        <ByLabel kind="LOCATION" period={period} report={await profitAndLossByLabel(db, period.from, period.to, "LOCATION")} />
      ) : (
        <Total report={await profitAndLoss(db, period.from, period.to)} />
      )}

      <p className="mt-3 text-xs text-muted-foreground">
        Net income shows as current-year earnings on the{" "}
        <Link
          href="/reports/balance-sheet"
          className="underline underline-offset-3 hover:text-foreground"
        >
          balance sheet
        </Link>
        ; prior years&rsquo; roll into retained earnings there.
      </p>
    </div>
  );
}

const VIEWS = [
  { view: null, label: "Total" },
  { view: "month", label: "By month" },
  { view: "class", label: "By class" },
  { view: "location", label: "By location" },
] as const;
type View = (typeof VIEWS)[number]["view"];

/** The views as links: which one lives in the URL with the period. */
function ViewSwitch({ period, current }: { period: Period; current: View }) {
  const href = (view: View) => {
    const q = periodParams(period);
    if (view) q.set("view", view);
    return `/reports/pnl?${q}`;
  };
  return (
    <nav aria-label="Profit and loss view" className="flex max-w-full overflow-x-auto border">
      {VIEWS.map(({ view, label }) => (
        <Link
          key={label}
          href={href(view)}
          aria-current={current === view ? "page" : undefined}
          className={cn(
            "px-2.5 py-1 text-sm whitespace-nowrap transition-colors",
            current === view ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {label}
        </Link>
      ))}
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

function ByMonth({ report }: { report: MonthlyProfitAndLoss }) {
  const { months, truncated } = report;
  return (
    <>
      {truncated && (
        <p className="mb-3 text-sm text-muted-foreground">
          The last {months.length} months of the period — pick a shorter one to see the rest.
        </p>
      )}
      <ColumnsTable caption="Profit and loss by month" report={report} columns={months.map((m) => ({ key: m.toISOString(), label: formatMonthYear(m) }))} />
    </>
  );
}

/** A column per class or location, the money that has none last. */
function ByLabel({ report, kind, period }: { report: LabelledProfitAndLoss; kind: "CLASS" | "LOCATION"; period: Period }) {
  const { one, many } = LABEL_WORDS[kind];
  const param = kind === "CLASS" ? "class" : "location";
  const to = (id: string | null) => {
    const q = periodParams(period);
    q.set(param, id ?? NO_LABEL);
    return `/transactions?${q}`;
  };
  return (
    <>
      <p className="mb-3 max-w-3xl text-sm text-muted-foreground">
        {report.columns.length === 1 ? (
          <>
            No transaction in this period has a {one}. Make a list in{" "}
            <Link href="/classes" className="underline underline-offset-3 hover:text-foreground">
              Classes &amp; tags
            </Link>
            , then set them on Transactions.{" "}
          </>
        ) : null}
        The columns add up to the whole profit &amp; loss. Unassigned is every transaction without a {one}
        {report.byHandCents !== 0 ? (
          <>
            , and the journal entries written by hand, which can&rsquo;t have one (<Money cents={report.byHandCents} /> of net income)
          </>
        ) : (
          <>. Journal entries written by hand can&rsquo;t have one, so they land there too</>
        )}
        .
      </p>
      <ColumnsTable
        caption={`Profit and loss by ${one}`}
        report={report}
        columns={report.columns.map((c) => ({ key: c.id ?? NO_LABEL, label: c.name, href: to(c.id), title: `The transactions ${c.id ? `in ${c.name}` : `with none of your ${many}`}` }))}
      />
    </>
  );
}

type Columns = { income: ColumnRow[]; expense: ColumnRow[]; totals: { income: number[]; expense: number[]; net: number[] } };

/** Accounts down, months or classes across, a total at the end. */
function ColumnsTable({ caption, report, columns }: { caption: string; report: Columns; columns: Array<{ key: string; label: string; href?: string; title?: string }> }) {
  const { income, expense, totals } = report;
  const cellCls = "px-3 py-1.5 text-right font-mono tabular-nums whitespace-nowrap";
  const section = (title: string, rows: ColumnRow[], columnTotals: number[], label: string) => (
    <>
      <tr className="bg-muted/50">
        <th colSpan={columns.length + 2} scope="colgroup" className="px-4 py-2 text-left text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title}
        </th>
      </tr>
      {rows.map((r) => (
        <tr key={r.id} className="border-t">
          <th scope="row" className="sticky left-0 bg-card px-4 py-1.5 text-left font-normal whitespace-nowrap">
            <span className="mr-2 text-muted-foreground">{r.code}</span>
            {r.name}
          </th>
          {r.amounts.map((v, i) => (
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
        {columnTotals.map((v, i) => (
          <td key={i} className={cellCls}>
            <Money cents={v} />
          </td>
        ))}
        <td className={cellCls}><Money cents={sum(columnTotals)} /></td>
      </tr>
    </>
  );

  if (income.length === 0 && expense.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing booked in this period.</p>;
  }
  return (
    <Card className="gap-0 overflow-hidden py-0">
      {/* A focusable region, so the columns past the edge scroll by keyboard (R-M57);
          the outline inset, as components/ui/table.tsx draws it, since the Card clips. Relative, or the hidden caption widens the page. */}
      <div
        className="relative overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        tabIndex={0}
        role="region"
        aria-label={`${caption}, scrolls sideways`}
      >
        <table className="w-full text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-b">
              <th scope="col" className="sticky left-0 bg-card px-4 py-2 text-left text-xs font-medium tracking-wide text-muted-foreground uppercase">
                Account
              </th>
              {columns.map((c) => (
                <th key={c.key} scope="col" className="px-3 py-2 text-right text-xs font-medium whitespace-nowrap text-muted-foreground">
                  {c.href ? (
                    <Link href={c.href} title={c.title} className="inline-block max-w-40 truncate align-bottom hover:text-foreground hover:underline">
                      {c.label}
                    </Link>
                  ) : (
                    c.label
                  )}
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
  );
}
