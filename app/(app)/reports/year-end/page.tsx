import Link from "next/link";
import { fiscalYearChoice, fiscalYearDays, fiscalYearLabel, form1099Year } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import { Download } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { mayCloseBooks } from "@/lib/roles";
import { PdfButton } from "@/components/ExportButton";
import ReportIntro from "@/components/ReportIntro";
import YearNav from "@/components/YearNav";
import { requireWorkspace } from "@/lib/auth/workspace";
import { year1099 } from "@/lib/form1099";
import { yearEnd } from "@/lib/reports";
import { taxFormOf } from "@/lib/companyProfile";
import { TAX_FORMS } from "@/lib/taxForms";
import { closeChecks } from "@/lib/close";
import { booksLock } from "@/lib/lock";
import { formatUSD } from "@/lib/money";
import { formatDate, startOfDay, toInputDate } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { EXPORT_LABEL, type ExportReport } from "@/lib/exports";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import LockCard from "./LockCard";
import BookResidualButton from "./BookResidualButton";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Year-end" };

type SP = Promise<{ year?: string }>;

// The January page. The company's federal return, by its business type, and a
// Delaware corporation's franchise tax report are done from what is here, not
// here. This page is the handoff — the files a preparer asks for, the two
// numbers Delaware asks for, what is still undecided — and the lock that keeps
// the filed year from moving afterwards.
export default async function YearEndPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace, role } = await requireWorkspace();
  const sp = single(await searchParams);
  // The company's clock: which year is this one, and its today (R-M17).
  // Its fiscal years are each named for the calendar year they end in
  // (lib/fiscalYear.ts → fiscalYearChoice).
  const [now, fiscalStart, first, settings] = await Promise.all([
    companyNow(db),
    fiscalStartMonth(db),
    db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } }),
    db.workspaceSettings.findFirst({ select: { entityType: true } }),
  ]);
  // A company that never said what it is has a Delaware C-corp's chart (lib/workspaces.ts).
  const unsaid = !settings?.entityType;
  const form = taxFormOf(settings?.entityType);
  const corporation = unsaid || form === "FORM_1120" || form === "FORM_1120S";
  const { year, years, current } = fiscalYearChoice(sp.year, now, first?.date ?? null, fiscalStart);
  const toDate = year === current;

  // This year's checklist and its residuals run through the company's today,
  // not a year end still to come (R-H9).
  const days = fiscalYearDays(year, fiscalStart);
  const closeThrough = toDate ? startOfDay(now) : days.last;
  // 1099s go by calendar year whatever the fiscal year (lib/fiscalYear.ts → form1099Year).
  const payeeYear = form1099Year(year, fiscalStart);
  const yearName = fiscalYearLabel(year, fiscalStart);
  // The checklist after the rest, not beside it: it is ten reads of its own,
  // and all together they asked for more connections than the pool has.
  const [lock, ye, buckets, list1099] = await Promise.all([
    booksLock(db),
    yearEnd(db, year),
    db.account.findMany({ where: { code: { in: ["6900", "4990"] } }, select: { id: true, code: true } }),
    year1099(db, payeeYear),
  ]);
  const checks = await closeChecks(db, days.first, closeThrough);
  // The 1099s page's own list: one person under two spellings is one line.
  const atLeast = `$${(list1099.thresholdCents / 100).toLocaleString("en-US")} or more`;
  const over1099 = list1099.contractors.filter((c) => c.status !== "under" && c.status !== "not-needed" && (c.status === "by-hand" || c.totalCents >= list1099.thresholdCents));
  const noneNeeded = list1099.contractors.some((c) => c.status === "not-needed");
  const paidLess = list1099.contractors.filter((c) => c.status === "under" && c.totalCents > 0).length;
  const { from, to, pnl, totalAssets, fxNote, uncategorized } = ye;
  const uncategorizedTotal = uncategorized.out + uncategorized.in;
  const bucketId = (code: string) => buckets.find((b) => b.code === code)?.id;

  // This year's files stop at today, as their labels say (L65).
  const filesTo = toDate ? now : to;
  const range = `from=${toInputDate(from)}&to=${toInputDate(filesTo)}`;
  const asOf = `asOf=${toInputDate(filesTo)}`;
  const ws = `ws=${workspace.id}`;
  const files: Array<{ report: ExportReport; query: string; detail: string }> = [
    { report: "pnl", query: `${range}&${ws}`, detail: toDate ? `${formatDate(from)} to today` : `${formatDate(from)} – ${formatDate(to)}` },
    { report: "tax", query: `${range}&${ws}`, detail: `Income and expenses by tax form line, ${yearName}` },
    { report: "pnl-by-month", query: `${range}&${ws}`, detail: `A column per month, ${yearName}` },
    { report: "balance-sheet", query: `${asOf}&${ws}`, detail: toDate ? "As of today" : `As of ${formatDate(to)}` },
    { report: "trial-balance", query: `${asOf}&${ws}`, detail: toDate ? "As of today" : `As of ${formatDate(to)}` },
    { report: "general-ledger", query: `${range}&${ws}`, detail: `Every line, ${yearName}` },
    {
      report: "payees",
      query: `from=${payeeYear}-01-01&to=${payeeYear}-12-31&${ws}`,
      detail: `Contractors and professional fees, calendar ${payeeYear}`,
    },
  ];

  return (
    <div>
      <PageHeader
        title="Year-end"
        subtitle={`${workspace.name} · ${yearName}${fiscalStart === 1 ? "" : ` · ${formatDate(from)} – ${formatDate(to)}`}`}
        actions={
          <YearNav years={years} year={year} current={current} fiscalStart={fiscalStart} href={(y) => `/reports/year-end?year=${y}`} />
        }
      />

      <ReportIntro>
        What the tax preparer needs{unsaid ? " for the federal 1120 and the Delaware franchise tax report" : form ? ` for ${TAX_FORMS[form].name}` : ""},
        in the files they ask for — then close the year so the numbers they
        filed from stay put.
      </ReportIntro>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle as="h2">Before you send it</CardTitle>
            <CardDescription>
              Each of these is a question the preparer will ask you anyway.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {/* The close checklist (lib/close.ts, S86): the bank, pending
                charges, and Wise's residuals, each with where to fix it. */}
            <ul className="space-y-2">
              {checks
                .filter((c) => c.id !== "review")
                .map((c) => (
                  <li key={c.id} className="flex items-start justify-between gap-4">
                    <span className="min-w-0">
                      <span className="block">{c.label}</span>
                      {c.status !== "ok" && <span className="block text-xs text-muted-foreground">{c.detail}</span>}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {c.status === "ok" ? (
                        <Badge variant="positive">OK</Badge>
                      ) : c.residual ? (
                        <BookResidualButton
                          accountId={c.residual.accountId}
                          through={toInputDate(closeThrough)}
                          label={`Book ${formatUSD(Math.abs(c.residual.cents))} to 4950`}
                          about={c.label}
                        />
                      ) : c.href ? (
                        <Link href={c.href} className="underline underline-offset-3">
                          {c.status === "note" ? "See it" : "Fix"}
                          {/* Which one, for a list of links read on their own (R-L76). */}
                          <span className="sr-only">: {c.label}</span>
                        </Link>
                      ) : null}
                    </span>
                  </li>
                ))}
            </ul>
            <div className="flex items-center justify-between gap-4">
              <span>Uncategorised in {yearName}</span>
              {uncategorizedTotal === 0 ? (
                <Badge variant="positive">None</Badge>
              ) : (
                <span className="flex gap-3">
                  {uncategorized.out > 0 && (
                    <Link
                      href={`/transactions?status=review&account=${bucketId("6900") ?? ""}&${range}`}
                      className="underline underline-offset-3"
                    >
                      {uncategorized.out} out
                    </Link>
                  )}
                  {uncategorized.in > 0 && (
                    <Link
                      href={`/transactions?status=review&account=${bucketId("4990") ?? ""}&${range}`}
                      className="underline underline-offset-3"
                    >
                      {uncategorized.in} in
                    </Link>
                  )}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between">
              <span>Net income, {yearName}{toDate ? " to date" : ""}</span>
              <span><Money cents={pnl.netIncome} /></span>
            </div>
            <div className="flex items-center justify-between">
              <span>
                Total gross assets, {toDate ? "today" : formatDate(to)}
                {corporation && (
                  <span className="block text-xs text-muted-foreground">
                    The number Delaware asks {unsaid ? "for" : "its corporations for"} under the assumed par value method
                  </span>
                )}
                {fxNote && <span className="block text-xs text-muted-foreground">{fxNote}</span>}
              </span>
              <span><Money cents={totalAssets} /></span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle as="h2">The package</CardTitle>
            <CardDescription>The CSVs a preparer asks for. Every statement page has the same button for any period.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {/* Everything at once — the CSVs and every receipt from the year (S26). */}
            <Button asChild className="mb-2 w-full">
              <a href={`/api/export/year-end?year=${year}&${ws}`}>
                <Download />
                Download all of {yearName}, with receipts (.zip)
              </a>
            </Button>
            <a href={`/api/export/year-end?year=all&${ws}`} className="block pb-2 text-center text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
              …or everything since the books began
            </a>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">For a bank or a lender</div>
                <div className="text-xs text-muted-foreground">
                  Profit &amp; loss, balance sheet and cash flow in one PDF, with the year before beside them
                </div>
              </div>
              <PdfButton statement="package" workspaceId={workspace.id} from={from} to={filesTo} />
            </div>
            {files.map((f) => (
              <div key={f.report} className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-medium">{EXPORT_LABEL[f.report]}</div>
                  <div className="text-xs text-muted-foreground">{f.detail}</div>
                </div>
                <Button variant="outline" size="sm" asChild>
                  <a href={`/api/export/${f.report}?${f.query}`} aria-label={`Download ${EXPORT_LABEL[f.report]} CSV`}>
                    <Download />
                    CSV
                  </a>
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>

        {/* The 1099-NEC list (S85): due Jan 31 for US contractors paid the year's threshold. */}
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle as="h2">Paid {atLeast} · {payeeYear}</CardTitle>
            <CardDescription>
              From {list1099.accounts.map((a) => `${a.code} ${a.name}`).join(", ") || "the contractor accounts"}, by person. A US contractor or firm paid{" "}
              {atLeast} by bank transfer usually gets a 1099-NEC by January 31 — not a corporation,
              and not one paid by card. Their details, and the file to send from, are under{" "}
              <Link href={`/reports/1099?year=${payeeYear}`} className="underline underline-offset-3 hover:text-foreground">
                1099s
              </Link>
              .
              {fiscalStart !== 1 && ` 1099s go by calendar year whatever the fiscal year: this is calendar ${payeeYear}.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {over1099.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {noneNeeded ? "Nobody who gets a form" : "Nobody"} was paid {atLeast} on those accounts in {payeeYear}
                {paidLess > 0 ? ` (${paidLess} paid less)` : ""}.
              </p>
            ) : (
              <ul className="divide-y text-sm">
                {over1099.map((p) => (
                  <li key={p.party?.id ?? p.name} className="flex items-center justify-between gap-4 py-2">
                    <span className="min-w-0">
                      {/* Wrapped, not cut short: the example is how one payee is told from another. */}
                      <span className="block font-medium break-words">{p.name}</span>
                      <span className="block text-xs break-words text-muted-foreground">
                        {p.payments} {p.payments === 1 ? "payment" : "payments"} · e.g. {p.payees[0]?.example}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono"><Money cents={p.totalCents} /></span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <div className="lg:col-span-2">
          <LockCard
            // Its close date starts from the year's last day: a new one when
            // the year changes, or when Settings moves where the year ends.
            key={`${year}:${fiscalStart}`}
            workspaceId={workspace.id}
            canClose={mayCloseBooks(role)}
            lock={lock}
            // The year in progress can't be closed through its last day; the
            // last month-end before today can.
            suggestedThrough={toDate ? new Date(now.getFullYear(), now.getMonth(), 0) : to}
          />
        </div>
      </div>

      <p className="mt-4 text-xs text-muted-foreground">
        Cash basis. Balances as of {toDate ? "today" : formatDate(to)}
        {corporation ? `; ${unsaid ? "the franchise tax itself is" : "a Delaware corporation's franchise tax is"} filed at icis.corp.delaware.gov by March 1.` : "."}
      </p>
    </div>
  );
}
