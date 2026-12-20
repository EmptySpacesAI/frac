import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import ReportIntro from "@/components/ReportIntro";
import PeriodPicker from "@/components/PeriodPicker";
import StatCard from "@/components/StatCard";
import ExportButton, { PdfButton } from "@/components/ExportButton";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import { cashFlow, type CashFlowRow, type CashFlowSection } from "@/lib/reports";
import { resolvePeriod } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { cn } from "@/lib/utils";
import { Card, CardFooter } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Cash flow" };

type SP = Promise<{ from?: string; to?: string; period?: string }>;

const SECTIONS: CashFlowSection[] = ["operating", "investing", "financing"];

const SECTION_LABEL: Record<CashFlowSection, string> = {
  operating: "Operating activities",
  investing: "Investing activities",
  financing: "Financing activities",
};

// Which account files where: lib/reports.ts → sectionFor (by code band).
const SECTION_BLURB: Record<CashFlowSection, string> = {
  operating: "Cash from day-to-day business — customers in, vendors, payroll and the card bill out.",
  investing: "Cash from buying or selling long-term assets.",
  financing: "Cash from owners and lenders: what they put in, what they take out, loans and their repayment.",
};

export default async function CashFlowPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  const period = resolvePeriod(sp.from, sp.to, sp.period, "ytd", await companyNow(db), await fiscalStartMonth(db));
  const { rows: sectionRows, totals: sectionTotals, openingCash, closingCash, netChange: totalDelta, cashCodes } =
    await cashFlow(db, period.from, period.to);

  return (
    <div>
      <PageHeader
        title="Cash flow"
        subtitle={period.label}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            <ExportButton report="cash-flow" workspaceId={workspace.id} from={period.from} to={period.to} />
            <PdfButton statement="cash-flow" workspaceId={workspace.id} from={period.from} to={period.to} />
          </div>
        }
      />

      <ReportIntro>
        How cash moved through your bank accounts — the opening balance, where it
        came in, where it went out, the closing balance. Different from the
        P&amp;L: it includes money raised and card paydowns, and leaves out
        spending still on the card.
      </ReportIntro>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Opening cash" value={<Money cents={openingCash} />} />
        <StatCard
          label="Net change"
          value={formatUSD(totalDelta, { signed: "always" })}
          emphasized={totalDelta !== 0}
        />
        <StatCard label="Closing cash" value={<Money cents={closingCash} />} />
      </div>

      <Card className="gap-0 overflow-hidden py-0">
        {SECTIONS.map((s, i) => (
          <SectionBlock
            key={s}
            label={SECTION_LABEL[s]}
            blurb={SECTION_BLURB[s]}
            rows={sectionRows[s]}
            total={sectionTotals[s]}
            divider={i > 0}
          />
        ))}
        <CardFooter className="justify-between px-4 py-3">
          <span className="font-medium">Net change in cash</span>
          <span
            className={cn(
              "font-mono text-base font-medium",
              totalDelta > 0 ? "text-positive" : totalDelta < 0 && "text-negative"
            )}
          >
            {formatUSD(totalDelta, { signed: "always" })}
          </span>
        </CardFooter>
      </Card>

      <p className="mt-3 text-xs text-muted-foreground">
        Computed from every journal entry that touches a cash account
        ({cashCodes.join(", ")}). Inter-cash transfers net to zero and are excluded.
      </p>
    </div>
  );
}

// Same shape as ReportSection, plus a one-line blurb in the header and signed,
// coloured amounts — so it stays local rather than widening the shared one.
function SectionBlock({
  label,
  blurb,
  rows,
  total,
  divider,
}: {
  label: string;
  blurb: string;
  rows: CashFlowRow[];
  total: number;
  divider: boolean;
}) {
  return (
    <section className={divider ? "border-t" : undefined}>
      <div className="flex items-baseline justify-between gap-4 border-b bg-muted/50 px-4 py-2">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {label}
        </h2>
        <p className="truncate text-xs text-muted-foreground">{blurb}</p>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">
          No {label.toLowerCase()} this period.
        </p>
      ) : (
        <Table aria-label={label}>
          {/* The columns' names, for a screen reader moving through the cells
              (R-L92). The head row stays in the table, at no height, and its
              words are what's hidden: a thead taken out of the layout by
              sr-only was out of the table's structure too. */}
          <TableHeader className="[&_tr]:border-0">
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-0 p-0"><span className="sr-only">Code</span></TableHead>
              <TableHead className="h-0 p-0"><span className="sr-only">Account</span></TableHead>
              <TableHead className="h-0 p-0"><span className="sr-only">Amount</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const positive = r.amountCents > 0;
              return (
                <TableRow key={r.id}>
                  <TableCell className="w-20 pl-4 text-muted-foreground">{r.code}</TableCell>
                  <TableCell>{r.name}</TableCell>
                  {/* One notation down the column: + and − on rows and totals alike (A6-25). */}
                  <TableCell className={cn("w-36 pr-4 text-right font-mono", positive && "text-positive")}>
                    {formatUSD(r.amountCents, { signed: "always" })}
                  </TableCell>
                </TableRow>
              );
            })}
            <TableRow className="border-t hover:bg-transparent">
              <TableCell className="pl-4" />
              <TableCell className="font-medium text-muted-foreground">
                Net {label.split(" ")[0].toLowerCase()}
              </TableCell>
              <TableCell className="w-36 pr-4 text-right font-mono font-medium">{formatUSD(total, { signed: "always" })}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )}
    </section>
  );
}
