import Link from "next/link";
import { ClipboardCheck } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { mayEdit } from "@/lib/roles";
import { companyToday } from "@/lib/companyClock";
import { formatDate, toInputDate } from "@/lib/period";
import { nextStatementEnd, statementStandings, type StatementStanding } from "@/lib/statements";
import ChangedItems from "./ChangedItems";
import StatementDialog from "./StatementDialog";

export const dynamic = "force-dynamic";

export const metadata = { title: "Reconcile" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const NUM = "text-right font-mono tabular-nums";

export default async function ReconcilePage() {
  const { db, workspace, role } = await requireWorkspace();
  const [standings, today] = await Promise.all([statementStandings(db), companyToday(db)]);
  const edits = mayEdit(role);

  return (
    <div>
      <PageHeader title="Reconcile" />
      <ReportIntro>
        Tick off what is on a bank or card statement until it comes to the same balance as your books. It finds what a balance alone
        can&rsquo;t name: something entered twice, or never paid. For today&rsquo;s balance against the one your bank reports, see{" "}
        <Link href="/integrations" className="underline underline-offset-3 hover:text-foreground">
          Integrations
        </Link>
        .
      </ReportIntro>
      {standings.map((s) => (
        <ChangedItems key={s.account.id} account={s.account} changed={s.changed} />
      ))}
      {standings.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ClipboardCheck />
              </EmptyMedia>
              <EmptyTitle>Nothing to reconcile yet</EmptyTitle>
              <EmptyDescription>A bank or card account shows here once something is booked on it: connect one on Integrations, or import its statement.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Bank and card accounts">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Account</TableHead>
                <TableHead className={`${HEAD} hidden sm:table-cell`}>Reconciled through</TableHead>
                <TableHead className={`${HEAD} hidden text-right sm:table-cell`}>Balance then</TableHead>
                <TableHead className="pr-4">
                  <span className="sr-only">Reconcile</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {standings.map((s) => (
                <AccountRow key={s.account.id} standing={s} workspaceId={workspace.id} next={toInputDate(nextStatementEnd(s.finished[0]?.endDate ?? null, today))} edits={edits} />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <Past standings={standings} />
    </div>
  );
}

function AccountRow({ standing: { account, open, finished }, workspaceId, next, edits }: { standing: StatementStanding; workspaceId: string; next: string; edits: boolean }) {
  const last = finished[0];
  return (
    <TableRow>
      <TableCell className="pl-4 whitespace-normal">
        <span className="mr-2 text-muted-foreground">{account.code}</span>
        <span className="font-medium">{account.name}</span>
        <div className="text-xs text-muted-foreground sm:hidden">{last ? `Through ${formatDate(last.endDate)}` : "Never reconciled"}</div>
      </TableCell>
      <TableCell className="hidden text-muted-foreground sm:table-cell">{last ? formatDate(last.endDate) : "Never"}</TableCell>
      <TableCell className={`${NUM} hidden sm:table-cell`}>{last ? <Money cents={last.endingCents} currency={account.currency} /> : "—"}</TableCell>
      <TableCell className="pr-4 text-right">
        {open ? (
          <Button asChild size="sm">
            <Link href={`/reconcile/${open.id}`}>{edits ? "Continue" : "See"} {formatDate(open.endDate)}</Link>
          </Button>
        ) : edits && !account.isArchived ? (
          <StatementDialog workspaceId={workspaceId} account={{ id: account.id, name: account.name, currency: account.currency, isCard: account.isCard }} endDate={next}>
            <Button variant="outline" size="sm" aria-label={`Reconcile ${account.name}`}>
              Reconcile
            </Button>
          </StatementDialog>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/** Four accounts' worth of four years. */
const PAST_SHOWN = 200;

function Past({ standings }: { standings: StatementStanding[] }) {
  const all = standings.flatMap((s) => s.finished.map((f) => ({ ...f, account: s.account }))).sort((a, b) => b.endDate.getTime() - a.endDate.getTime());
  if (all.length === 0) return null;
  const shown = all.slice(0, PAST_SHOWN);
  return (
    <section className="mt-8">
      <h2 className="mb-3 font-heading text-lg font-medium">Past statements</h2>
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="Past statements">
          <TableHeader className="bg-muted/50">
            <TableRow className="hover:bg-transparent">
              <TableHead className={`${HEAD} pl-4`}>Statement</TableHead>
              <TableHead className={HEAD}>Account</TableHead>
              <TableHead className={`${HEAD} hidden text-right sm:table-cell`}>Items</TableHead>
              <TableHead className={`${HEAD} pr-4 text-right`}>Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((f) => (
              <TableRow key={f.id}>
                <TableCell className="pl-4">
                  <Link href={`/reconcile/${f.id}`} className="font-medium hover:underline">
                    {formatDate(f.endDate)}
                  </Link>
                </TableCell>
                <TableCell className="whitespace-normal text-muted-foreground">{f.account.name}</TableCell>
                <TableCell className={`${NUM} hidden sm:table-cell`}>{f.items}</TableCell>
                <TableCell className={`${NUM} pr-4`}>
                  <Money cents={f.endingCents} currency={f.account.currency} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      {all.length > PAST_SHOWN && <p className="mt-2 text-xs text-muted-foreground">The newest {PAST_SHOWN} of {all.length}.</p>}
    </section>
  );
}
