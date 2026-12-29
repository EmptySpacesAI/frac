import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import YearNav from "@/components/YearNav";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyNow } from "@/lib/companyClock";
import { fiscalYearChoice, fiscalYearDays, fiscalYearLabel } from "@/lib/fiscalYear";
import { formatUSD } from "@/lib/money";
import { endOfDay, formatDate, toInputDate } from "@/lib/period";
import type { ReportRow } from "@/lib/reports";
import { single } from "@/lib/searchParams";
import { fiscalStartMonth } from "@/lib/settings";
import { taxReport, taxReportNotes, type TaxLine } from "@/lib/taxReport";

export const dynamic = "force-dynamic";

export const metadata = { title: "Tax report" };

type SP = Promise<{ year?: string }>;

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

// The year's income and expense in the order of the form they go on
// (lib/taxReport.ts). Everything on the P&L is somewhere on this page, so its
// bottom line is the P&L's.
export default async function TaxReportPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  const [now, fiscalStart, first] = await Promise.all([
    companyNow(db),
    fiscalStartMonth(db),
    db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } }),
  ]);
  const { year, years, current } = fiscalYearChoice(sp.year, now, first?.date ?? null, fiscalStart);
  const days = fiscalYearDays(year, fiscalStart);
  const to = endOfDay(year === current ? now : days.last);
  const report = await taxReport(db, days.first, to);
  const yearName = fiscalYearLabel(year, fiscalStart);
  const ledger = (r: ReportRow) => `/accounts/${r.id}?from=${toInputDate(days.first)}&to=${toInputDate(to)}`;
  const empty = report.lines.length + report.offForm.length + report.unassigned.length + report.notBooked.length === 0;
  const income = report.lines.filter((l) => l.kind === "INCOME");
  const expense = report.lines.filter((l) => l.kind === "EXPENSE");

  return (
    <div>
      <PageHeader
        title="Tax report"
        subtitle={`${report.form ? `${report.form.name} · ` : ""}${yearName}${fiscalStart === 1 ? "" : ` · ${formatDate(days.first)} – ${formatDate(days.last)}`}${year === current ? " to date" : ""}`}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <YearNav years={years} year={year} current={current} fiscalStart={fiscalStart} href={(y) => `/reports/tax?year=${y}`} />
            <ExportButton report="tax" workspaceId={workspace.id} from={days.first} to={to} />
          </div>
        }
      />

      <ReportIntro>
        The year&rsquo;s income and expenses in the order of the tax form they go on, for whoever prepares the return. Each
        account&rsquo;s line is set on the <Link href="/accounts" className="underline underline-offset-3 hover:text-foreground">chart of accounts</Link>.
      </ReportIntro>

      {report.unassigned.length > 0 && (
        <Alert variant="warning" className="mb-6">
          <TriangleAlert />
          <AlertTitle>
            {report.unassigned.length === 1 ? "One account has no tax line" : `${report.unassigned.length} accounts have no tax line`}
          </AlertTitle>
          <AlertDescription>
            They are at the bottom, on no line of the form. Give each one a line on the chart of accounts, or file what is in
            Uncategorized.
          </AlertDescription>
        </Alert>
      )}

      {empty ? (
        <p className="text-sm text-muted-foreground">No income or expenses booked in {yearName}.</p>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Tax report">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} w-28 pl-4`}>Line</TableHead>
                <TableHead className={HEAD}>What goes on it</TableHead>
                <TableHead className={`${HEAD} w-36 pr-4 text-right`}>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <Lines title="Income" lines={income} ledger={ledger} />
              <Lines title="Expenses" lines={expense} ledger={ledger} />
              {report.offForm.length > 0 && (
                <>
                  <SectionRow>Not on {report.form?.short}</SectionRow>
                  {report.offForm.map((c) => (
                    <LineRows key={c.category} place="No line" amountCents={c.amountCents} title={c.label} accounts={c.accounts} ledger={ledger} />
                  ))}
                </>
              )}
              {report.unassigned.length > 0 && (
                <>
                  <SectionRow>No tax line set</SectionRow>
                  {report.unassigned.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="pl-4 text-warning">No line</TableCell>
                      <TableRowHead className="whitespace-normal">
                        <AccountLink row={a} href={ledger(a)} />
                        <span className="text-muted-foreground"> · {a.kind === "INCOME" ? "income" : "expense"}</span>
                      </TableRowHead>
                      <TableCell className="pr-4 text-right font-mono">
                        <Money cents={a.amountCents} />
                      </TableCell>
                    </TableRow>
                  ))}
                </>
              )}
              <TableRow className="border-t-2 font-medium hover:bg-transparent">
                <TableCell className="pl-4" />
                <TableRowHead className="font-[weight:inherit] whitespace-normal">Net income, as on the profit &amp; loss</TableRowHead>
                <TableCell className="pr-4 text-right font-mono">
                  <Money cents={report.netIncome} />
                </TableCell>
              </TableRow>
              {report.notBooked.length > 0 && (
                <>
                  <SectionRow>Worked out, not in the books</SectionRow>
                  {report.notBooked.map((n) => (
                    <TableRow key={n.what}>
                      <TableCell className="pl-4">{n.line.replace(/^line/, "Line")}</TableCell>
                      <TableRowHead className="whitespace-normal">
                        <Link href={`/${n.what}?year=${days.first.getFullYear()}`} className="hover:underline">
                          {n.label}
                        </Link>
                      </TableRowHead>
                      <TableCell className="pr-4 text-right font-mono">
                        <Money cents={n.amountCents} />
                      </TableCell>
                    </TableRow>
                  ))}
                </>
              )}
            </TableBody>
          </Table>
        </Card>
      )}

      {!empty && (
        <section className="mt-6 max-w-3xl">
          <h2 className="text-sm font-medium">Before you use these figures</h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
            {taxReportNotes(report, formatUSD).map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const SectionRow = ({ children }: { children: React.ReactNode }) => (
  <TableRow className="bg-muted/50 hover:bg-muted/50">
    {/* A header for the rows under it, so a screen reader says which part of the form a figure is in. */}
    <TableHead colSpan={3} scope="colgroup" className="h-auto py-1.5 pl-4 text-xs text-muted-foreground">
      {children}
    </TableHead>
  </TableRow>
);

const AccountLink = ({ row, href }: { row: ReportRow; href: string }) => (
  <Link href={href} className="hover:underline">
    <span className="mr-2 text-muted-foreground">{row.code}</span>
    {row.name}
  </Link>
);

function Lines({ title, lines, ledger }: { title: string; lines: TaxLine[]; ledger: (r: ReportRow) => string }) {
  if (lines.length === 0) return null;
  return (
    <>
      <SectionRow>{title}</SectionRow>
      {lines.map((l) => (
        <LineRows
          key={`${l.line}:${l.categories[0].category}`}
          place={l.line ? l.line.replace(/^line/, "Line").replace("Schedule K, line", "Sch. K") : ""}
          amountCents={l.amountCents}
          title={l.categories.map((c) => c.label).join(" · ")}
          accounts={l.categories.flatMap((c) => c.accounts)}
          ledger={ledger}
        />
      ))}
    </>
  );
}

/** A line's total, then the accounts in it. */
function LineRows({
  place,
  title,
  amountCents,
  accounts,
  ledger,
}: {
  place: string;
  title: string;
  amountCents: number;
  accounts: ReportRow[];
  ledger: (r: ReportRow) => string;
}) {
  return (
    <>
      <TableRow className="font-medium hover:bg-transparent">
        <TableCell className="pl-4 align-top">{place}</TableCell>
        <TableRowHead className="font-[weight:inherit] whitespace-normal">{title}</TableRowHead>
        <TableCell className="pr-4 text-right align-top font-mono">
          <Money cents={amountCents} />
        </TableCell>
      </TableRow>
      {accounts.map((a) => (
        <TableRow key={a.id} className="border-t-0">
          <TableCell />
          <TableRowHead className="pl-6 whitespace-normal text-muted-foreground">
            <AccountLink row={a} href={ledger(a)} />
          </TableRowHead>
          <TableCell className="pr-4 text-right font-mono text-muted-foreground">
            <Money cents={a.amountCents} />
          </TableCell>
        </TableRow>
      ))}
    </>
  );
}
