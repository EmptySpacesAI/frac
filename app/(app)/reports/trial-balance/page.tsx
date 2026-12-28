import PageHeader from "@/components/PageHeader";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import { requireWorkspace } from "@/lib/auth/workspace";
import ReportIntro from "@/components/ReportIntro";
import AsOfPicker from "@/components/AsOfPicker";
import ExportButton from "@/components/ExportButton";
import BasisSwitch, { AccrualNote } from "@/components/BasisSwitch";
import { accrualHref, basisOf, type Basis } from "@/lib/accrual";
import Link from "next/link";
import { formatUSD } from "@/lib/money";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import { fiscalYearStart } from "@/lib/fiscalYear";
import { trialBalance, type TrialBalanceRow } from "@/lib/reports";
import { resolveAsOf, toInputDate } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { single } from "@/lib/searchParams";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";

export const dynamic = "force-dynamic";

export const metadata = { title: "Trial balance" };

type SP = Promise<{ asOf?: string; basis?: string }>;

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

export default async function TrialBalancePage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const { asOf, basis: basisParam } = single(await searchParams);
  const basis = basisOf(basisParam);
  const [now, fiscalStart] = await Promise.all([companyNow(db), fiscalStartMonth(db)]);
  const period = resolveAsOf(asOf, now, fiscalStart);
  // Each row opens its account's ledger for this fiscal year through the same
  // day, so the ledger closes on the row's balance (R-H8).
  const ledger = `from=${toInputDate(fiscalYearStart(period.date, fiscalStart))}&to=${toInputDate(period.date)}`;
  const { sections, totalDebit, totalCredit, balanced } = await trialBalance(db, period.date, basis);
  const drift = totalDebit - totalCredit;

  return (
    <div>
      <PageHeader
        title="Trial balance"
        subtitle={period.label}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <BasisSwitch basis={basis} path="/reports/trial-balance" params={{ asOf: toInputDate(period.date) }} />
            <AsOfPicker date={period.date} activePreset={period.preset} today={toInputDate(now)} fiscalStart={fiscalStart} />
            <ExportButton report="trial-balance" workspaceId={workspace.id} asOf={period.date} basis={basis} />
          </div>
        }
      />

      <ReportIntro>
        Every account&rsquo;s balance on one page, debits against credits. The
        two totals always match when the books are sound
        {basis === "cash" ? "; click an account for its ledger." : "."}
        <AccrualNote basis={basis} />
      </ReportIntro>

      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="Trial balance">
          <TableHeader className="bg-muted/50">
            <TableRow className="hover:bg-transparent">
              <TableHead className={`${HEAD} w-20 pl-4`}>Code</TableHead>
              <TableHead className={HEAD}>Account</TableHead>
              <TableHead className={`${HEAD} w-36 text-right`}>Debit</TableHead>
              <TableHead className={`${HEAD} w-36 pr-4 text-right`}>Credit</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sections.map((s) => (
              <Section key={s.type} label={ACCOUNT_TYPE_LABEL[s.type]} rows={s.rows} ledger={ledger} basis={basis} />
            ))}
          </TableBody>
          <TableFooter>
            <TableRow className="hover:bg-transparent">
              <TableCell className="pl-4" />
              <TableRowHead className="font-[weight:inherit]">Totals</TableRowHead>
              <TableCell className="text-right font-mono"><Money cents={totalDebit} /></TableCell>
              <TableCell className="pr-4 text-right font-mono"><Money cents={totalCredit} /></TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </Card>

      {balanced ? (
        <Alert variant="positive" role="status" className="mt-3 w-fit">
          <CircleCheck />
          <AlertTitle>
            Trial balance proves out — total debits <Money cents={totalDebit} /> = total credits{" "}
            <Money cents={totalCredit} />
          </AlertTitle>
        </Alert>
      ) : (
        <Alert variant="destructive" className="mt-3 w-fit">
          <TriangleAlert />
          <AlertTitle>
            Off by <Money cents={drift} /> — at least one journal entry is unbalanced.
          </AlertTitle>
        </Alert>
      )}
    </div>
  );
}

function Section({ label, rows, ledger, basis }: { label: string; rows: TrialBalanceRow[]; ledger: string; basis: Basis }) {
  return (
    <>
      <TableRow className="bg-muted/50 hover:bg-muted/50">
        {/* A header for the rows under it, so a screen reader says which kind of account a balance is. */}
        <TableHead colSpan={4} scope="colgroup" className="h-auto py-1.5 pl-4 text-xs text-muted-foreground">
          {label}
        </TableHead>
      </TableRow>
      {rows.map((r) => (
        <TableRow key={r.id}>
          <TableCell className="pl-4 text-muted-foreground">{r.code}</TableCell>
          <TableRowHead>
            {/* An account's ledger is the cash books', so it wouldn't end on an accrual balance. */}
            {basis === "accrual" && !accrualHref(r.id) ? (
              r.name
            ) : (
              <Link href={accrualHref(r.id) ?? `/accounts/${r.id}?${ledger}`} className="hover:underline">
                {r.name}
              </Link>
            )}
          </TableRowHead>
          <TableCell className="text-right font-mono">
            {r.debitBal > 0 ? formatUSD(r.debitBal) : ""}
          </TableCell>
          <TableCell className="pr-4 text-right font-mono">
            {r.creditBal > 0 ? formatUSD(r.creditBal) : ""}
          </TableCell>
        </TableRow>
      ))}
    </>
  );
}
