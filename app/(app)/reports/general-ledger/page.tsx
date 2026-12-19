import Link from "next/link";
import { fiscalStartMonth } from "@/lib/settings";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import PeriodPicker from "@/components/PeriodPicker";
import ExportButton from "@/components/ExportButton";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import { formatDate, periodParams, resolvePeriod } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import { generalLedger } from "@/lib/reports";
import { BookOpen, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "General ledger" };

type SP = Promise<{ from?: string; to?: string; period?: string }>;

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

// Lines the page renders; the CSV has no cap. Every closing balance is the
// period's whatever the cap (M5); past it the rows stop early and each account
// says how many it left out. At 20,000 a year-to-date page was 15–30 MB of
// HTML rendered on a quarter of a CPU (sweep S20).
const LINE_CAP = 3000;

// Every account's activity for the period with the balance carried in and
// running through — what "send me the GL" means. One account's ledger with
// its search and running balance is /accounts/[id]; this is all
// of them at once, for reading a year end to end.
export default async function GeneralLedgerPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace } = await requireWorkspace();
  const sp = single(await searchParams);
  const period = resolvePeriod(sp.from, sp.to, sp.period, "ytd", await companyNow(db), await fiscalStartMonth(db));
  const { sections, lineCount, lineTotal, truncated } = await generalLedger(db, period.from, period.to, {
    cap: LINE_CAP,
  });
  const n = (x: number) => x.toLocaleString("en-US");

  return (
    <div>
      <PageHeader
        title="General ledger"
        subtitle={`${truncated ? `${n(lineCount)} of ${n(lineTotal)}` : n(lineTotal)} ${lineTotal === 1 ? "line" : "lines"} · ${period.label}`}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <PeriodPicker from={period.from} to={period.to} activePreset={period.presetId} />
            <ExportButton report="general-ledger" workspaceId={workspace.id} from={period.from} to={period.to} />
          </div>
        }
      />

      <ReportIntro>
        Every account, every line, with the balance carried in from before the
        period and running through it. The full detail behind the trial
        balance; the CSV is the file a tax preparer asks for.
      </ReportIntro>

      {truncated && (
        <Alert variant="warning" className="mb-4" role="status">
          <TriangleAlert />
          <AlertTitle>Showing the first {n(LINE_CAP)} of {n(lineTotal)} lines</AlertTitle>
          <AlertDescription>
            Every closing balance is the period&rsquo;s; the rows stop early. Open an account for all of its
            lines, narrow the period, or export the CSV, which has no cap.
          </AlertDescription>
        </Alert>
      )}

      {sections.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookOpen />
              </EmptyMedia>
              <EmptyTitle>Nothing in this period</EmptyTitle>
              <EmptyDescription>No account has a balance or a line in it.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <div className="space-y-6">
          {sections.map((s) => (
            <section key={s.type}>
              <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {ACCOUNT_TYPE_LABEL[s.type]}
              </h2>
              <div className="space-y-4">
                {s.accounts.map(({ account, openingCents, lines: rows, closingCents, lineTotal: total }) => (
                  <Card key={account.id} className="gap-0 overflow-hidden py-0">
                    <div className="flex items-center justify-between border-b bg-muted/50 px-4 py-2">
                      {/* A heading per account, under its type's h2 (S82, D2-13). */}
                      <h3 className="font-medium">
                        <Link
                          href={`/accounts/${account.id}?${periodParams(period).toString()}`}
                          className="hover:underline"
                        >
                          <span className="mr-2 text-muted-foreground">{account.code}</span>
                          {account.name}
                        </Link>
                      </h3>
                      <span className="text-sm text-muted-foreground">
                        {rows.length < total ? `${n(rows.length)} of ${n(total)}` : n(total)}{" "}
                        {total === 1 ? "line" : "lines"}
                      </span>
                    </div>
                    <Table aria-label={`${account.code} ${account.name}`}>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className={`${HEAD} w-28 pl-4`}>Date</TableHead>
                          <TableHead className={HEAD}>Description · contra</TableHead>
                          <TableHead className={`${HEAD} w-28 text-right`}>Debit</TableHead>
                          <TableHead className={`${HEAD} w-28 text-right`}>Credit</TableHead>
                          <TableHead className={`${HEAD} w-32 pr-4 text-right`}>Balance</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        <TableRow className="hover:bg-transparent">
                          <TableCell className="pl-4 text-muted-foreground">
                            {period.presetId === "all" ? "" : formatDate(period.from)}
                          </TableCell>
                          <TableCell className="text-muted-foreground">Opening balance</TableCell>
                          <TableCell />
                          <TableCell />
                          <TableCell className="pr-4 text-right font-mono"><Money cents={openingCents} /></TableCell>
                        </TableRow>
                        {rows.map((line) => {
                          const { running } = line;
                          return (
                            <TableRow key={line.id}>
                              <TableCell className="pl-4 align-top text-muted-foreground">
                                {formatDate(line.date)}
                              </TableCell>
                              <TableCell className="align-top whitespace-normal">
                                <div>{line.description || "—"}</div>
                                {line.memo && <div className="text-xs text-muted-foreground">{line.memo}</div>}
                                <div className="max-w-md truncate text-xs text-muted-foreground" title={line.contra}>
                                  {line.contra}
                                </div>
                              </TableCell>
                              <TableCell className="text-right align-top font-mono">
                                {line.debitCents > 0 ? formatUSD(line.debitCents) : ""}
                              </TableCell>
                              <TableCell className="text-right align-top font-mono">
                                {line.creditCents > 0 ? formatUSD(line.creditCents) : ""}
                              </TableCell>
                              <TableCell className="pr-4 text-right align-top font-mono">
                                <Money cents={running} />
                              </TableCell>
                            </TableRow>
                          );
                        })}
                        {rows.length < total && (
                          <TableRow className="hover:bg-transparent">
                            <TableCell />
                            <TableCell colSpan={4} className="text-sm text-muted-foreground">
                              {n(total - rows.length)} more {total - rows.length === 1 ? "line" : "lines"} in this
                              period —{" "}
                              <Link
                                href={`/accounts/${account.id}?${periodParams(period).toString()}`}
                                className="underline underline-offset-2 hover:text-foreground"
                              >
                                open the account
                              </Link>
                            </TableCell>
                          </TableRow>
                        )}
                        <TableRow className="border-t hover:bg-transparent">
                          <TableCell className="pl-4 text-muted-foreground">
                            {formatDate(period.to)}
                          </TableCell>
                          <TableCell className="font-medium text-muted-foreground">
                            Closing balance
                          </TableCell>
                          <TableCell />
                          <TableCell />
                          <TableCell className="pr-4 text-right font-mono font-medium">
                            <Money cents={closingCents} />
                          </TableCell>
                        </TableRow>
                      </TableBody>
                    </Table>
                  </Card>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
