import PageHeader from "@/components/PageHeader";
import { fiscalYearLabel, fiscalYearOf } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import { requireWorkspace } from "@/lib/auth/workspace";
import ReportIntro from "@/components/ReportIntro";
import AsOfPicker from "@/components/AsOfPicker";
import StatCard from "@/components/StatCard";
import ReportSection from "@/components/ReportSection";
import ExportButton, { PdfButton } from "@/components/ExportButton";
import BasisSwitch, { AccrualNote } from "@/components/BasisSwitch";
import { basisOf } from "@/lib/accrual";
import { balanceSheet, RETAINED_EARNINGS_CODE } from "@/lib/reports";
import { resolveAsOf, toInputDate } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Card, CardFooter } from "@/components/ui/card";
import { TableCell, TableRow, TableRowHead } from "@/components/ui/table";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Balance sheet" };

type SP = Promise<{ asOf?: string; basis?: string }>;

export default async function BalanceSheetPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const { asOf, basis: basisParam } = single(await searchParams);
  const basis = basisOf(basisParam);
  // "Today" is the company's (R-M17).
  const [now, fiscalStart] = await Promise.all([companyNow(db), fiscalStartMonth(db)]);
  const period = resolveAsOf(asOf, now, fiscalStart);
  const {
    assets,
    currentLiabilities,
    longTermLiabilities,
    equity,
    retainedEarningsCents,
    currentYearEarningsCents,
    totalAssets,
    totalCurrentAssets,
    totalCurrentLiabilities,
    totalLongTermLiabilities,
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity: totalLiabAndEquity,
    workingCapital,
    drift,
    balanced,
    fxNote,
  } = await balanceSheet(db, period.date, basis);
  const year = fiscalYearLabel(fiscalYearOf(period.date, fiscalStart), fiscalStart);

  return (
    <div>
      <PageHeader
        title="Balance sheet"
        subtitle={period.label}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <BasisSwitch basis={basis} path="/reports/balance-sheet" params={{ asOf: toInputDate(period.date) }} />
            <AsOfPicker date={period.date} activePreset={period.preset} today={toInputDate(now)} fiscalStart={fiscalStart} />
            <ExportButton report="balance-sheet" workspaceId={workspace.id} asOf={period.date} basis={basis} />
            <PdfButton statement="balance-sheet" workspaceId={workspace.id} asOf={period.date} basis={basis} />
          </div>
        }
      />

      <ReportIntro>
        What the company owns (cash), what it owes (cards, loans, money due back
        to its owners), and how it is funded (what owners put in, retained profit). Must
        always balance: Assets = Liabilities + Equity.
        {fxNote && <span className="mt-1 block">{fxNote}</span>}
        <AccrualNote basis={basis} />
      </ReportIntro>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Assets" value={<Money cents={totalAssets} />} />
        <StatCard label="Liabilities" value={<Money cents={totalLiabilities} />} />
        <StatCard label="Equity" value={<Money cents={totalEquity} />} emphasized />
      </div>

      <StatCard label="Working capital" value={<Money cents={workingCapital} />} className="mb-6">
        Current assets <Money cents={totalCurrentAssets} /> − current liabilities{" "}
        <Money cents={totalCurrentLiabilities} /> — what&rsquo;s free after
        near-term dues.
        {totalLongTermLiabilities > 0
          ? " Long-term liabilities are excluded; they aren't due in the near term."
          : ""}
      </StatCard>

      <Card className="gap-0 overflow-hidden py-0">
        <ReportSection
          title="Assets"
          rows={assets}
          total={totalAssets}
          emptyText="No asset balances as of this date."
        />
        <ReportSection
          title="Current liabilities"
          rows={currentLiabilities}
          total={totalCurrentLiabilities}
          emptyText="No current liabilities as of this date."
          showDivider
        />
        {longTermLiabilities.length > 0 && (
          <ReportSection
            title="Long-term liabilities"
            rows={longTermLiabilities}
            total={totalLongTermLiabilities}
            emptyText="No long-term liabilities as of this date."
            showDivider
          />
        )}
        <ReportSection
          title="Equity"
          rows={equity}
          total={totalEquity}
          emptyText="No equity as of this date."
          showDivider
          appendRows={
            retainedEarningsCents !== 0 || currentYearEarningsCents !== 0 ? (
              <>
                {retainedEarningsCents !== 0 && (
                  <TableRow>
                    <TableCell className="w-20 pl-4 text-muted-foreground">{RETAINED_EARNINGS_CODE}</TableCell>
                    <TableRowHead>
                      Retained Earnings
                      <div className="text-xs text-muted-foreground">
                        Earlier years&rsquo; net income, and anything booked to 3900
                      </div>
                    </TableRowHead>
                    <TableCell className="w-36 pr-4 text-right font-mono"><Money cents={retainedEarningsCents} /></TableCell>
                  </TableRow>
                )}
                {currentYearEarningsCents !== 0 && (
                  <TableRow>
                    <TableCell className="w-20 pl-4 text-muted-foreground">—</TableCell>
                    <TableRowHead>
                      Current year earnings
                      <div className="text-xs text-muted-foreground">
                        Net income for {year} to date, not yet in retained earnings
                      </div>
                    </TableRowHead>
                    <TableCell className="w-36 pr-4 text-right font-mono"><Money cents={currentYearEarningsCents} /></TableCell>
                  </TableRow>
                )}
              </>
            ) : undefined
          }
        />
        <CardFooter className="justify-between px-4 py-3">
          <span className="font-medium">Liabilities + Equity</span>
          <span className="text-base font-medium"><Money cents={totalLiabAndEquity} /></span>
        </CardFooter>
      </Card>

      {balanced ? (
        <Alert variant="positive" role="status" className="mt-3 w-fit">
          <CircleCheck />
          <AlertTitle>
            Assets <Money cents={totalAssets} /> = Liabilities + Equity <Money cents={totalLiabAndEquity} />
          </AlertTitle>
        </Alert>
      ) : (
        <Alert variant="destructive" className="mt-3 w-fit">
          <TriangleAlert />
          <AlertTitle>Out of balance by <Money cents={drift} /> — check journal entries.</AlertTitle>
        </Alert>
      )}
    </div>
  );
}
