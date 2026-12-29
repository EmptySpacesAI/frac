import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import StatCard from "@/components/StatCard";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { mayEdit } from "@/lib/roles";
import { formatDate, toInputDate } from "@/lib/period";
import { dayBeforeStatement, statementWork } from "@/lib/statements";
import ChangedItems from "../ChangedItems";
import { DiscardButton, UndoButton } from "../StatementButtons";
import StatementDialog from "../StatementDialog";
import Worksheet from "./Worksheet";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const r = await db.statementReconciliation.findUnique({ where: { id: (await params).id }, select: { account: { select: { name: true } } } });
  return { title: r ? `Reconcile ${r.account.name}` : "Reconcile" };
}

/** Rows the page lists. The first statement of an account has everything before it too: the oldest past these are one line. */
const LISTED = 500;

export default async function StatementPage({ params }: { params: Params }) {
  const { db, workspace, role } = await requireWorkspace();
  const work = await statementWork(db, (await params).id);
  if (!work) notFound();
  const { account } = work;
  const edits = mayEdit(role);
  const money = (cents: number) => <Money cents={cents} currency={account.currency} />;

  const older = work.items.slice(0, Math.max(0, work.items.length - LISTED));
  const listed = work.items.slice(older.length);
  const end = work.endDate;

  return (
    <div>
      <PageHeader
        title={account.name}
        subtitle={`Statement through ${formatDate(end)}${work.finishedAt ? `, reconciled ${formatDate(work.finishedAt)}` : ""}`}
        actions={
          !edits ? undefined : work.finishedAt ? (
            <UndoButton id={work.id} name={`${account.name}, ${formatDate(end)}`} />
          ) : (
            <>
              <StatementDialog
                workspaceId={workspace.id}
                account={{ id: account.id, name: account.name, currency: account.currency, isCard: account.isCard }}
                endDate={toInputDate(end)}
                statement={{ id: work.id, endingCents: work.endingCents }}
              >
                <Button variant="outline">
                  <Pencil />
                  Edit
                </Button>
              </StatementDialog>
              <DiscardButton id={work.id} />
            </>
          )
        }
      />
      <ChangedItems account={account} changed={work.changed} />
      {work.finishedAt ? (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <StatCard label={work.previous ? `Balance on ${formatDate(work.previous)}` : "Started from"} value={money(work.openingCents)} />
            <StatCard label={`${work.items.length} on the statement`} value={money(work.tickedCents)} />
            <StatCard label={`Balance on ${formatDate(end)}`} value={money(work.endingCents)} emphasized />
          </div>
          <Finished work={{ items: work.items, currency: account.currency }} />
        </>
      ) : (
        <Worksheet
          // Plain values: rows read through Prisma can't all cross to the browser.
          id={work.id}
          account={{ id: account.id, currency: account.currency, isCard: account.isCard }}
          openingCents={work.openingCents}
          endingCents={work.endingCents}
          previous={work.previous && formatDate(work.previous)}
          endDate={formatDate(end)}
          startsAfter={toInputDate(dayBeforeStatement(end))}
          older={{ count: older.length, ticked: older.filter((i) => i.ticked).length, tickedCents: older.reduce((s, i) => s + (i.ticked ? i.amountCents : 0), 0), before: listed[0] ? formatDate(listed[0].date) : "" }}
          items={listed.map((i) => ({ key: i.key, day: toInputDate(i.date), description: i.description, amountCents: i.amountCents }))}
          ticked={listed.filter((i) => i.ticked).map((i) => i.key)}
          edits={edits}
        />
      )}
    </div>
  );
}

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

function Finished({ work: { items, currency } }: { work: { items: Array<{ key: string; date: Date; description: string; amountCents: number }>; currency: string } }) {
  const shown = items.slice(-LISTED);
  return (
    <>
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="On this statement">
          <TableHeader className="bg-muted/50">
            <TableRow className="hover:bg-transparent">
              <TableHead className={`${HEAD} w-32 pl-4`}>Date</TableHead>
              <TableHead className={HEAD}>Description</TableHead>
              <TableHead className={`${HEAD} pr-4 text-right`}>Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((i) => (
              <TableRow key={i.key}>
                <TableCell className="pl-4 whitespace-nowrap text-muted-foreground">{formatDate(i.date)}</TableCell>
                <TableCell className="min-w-40 break-words whitespace-normal">{i.description}</TableCell>
                <TableCell className="pr-4 text-right font-mono tabular-nums">
                  <Money cents={i.amountCents} currency={currency} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      {items.length > LISTED && <p className="mt-2 text-xs text-muted-foreground">The newest {LISTED} of {items.length}.</p>}
    </>
  );
}
