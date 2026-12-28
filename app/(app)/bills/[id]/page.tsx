import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import DocumentPayments from "@/components/DocumentPayments";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import { STATE_VARIANT } from "@/components/invoices/InvoiceDocument";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { billPayments, listBills, paymentsFor } from "@/lib/bills";
import { companyToday } from "@/lib/companyClock";
import { paymentFunds } from "@/lib/documentPayments";
import { shownFilename } from "@/lib/documents";
import { formatQuantity, STATE_LABEL } from "@/lib/documentMath";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { formatDate, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { matchPayment, recordPayment, removePayment, searchPayments } from "../actions";
import { BillFilePanel, RemoveBillButton } from "./BillActions";

export const dynamic = "force-dynamic";

/** Who the bill is from, so several open in tabs, or in the history, can be told apart. */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db } = await requireWorkspace();
  const b = await db.bill.findUnique({ where: { id }, select: { vendorName: true, number: true } });
  return { title: b ? `Bill from ${b.vendorName}${b.number ? `, ${b.number}` : ""}` : "Bill" };
}

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

export default async function BillPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, role } = await requireWorkspace();
  const [[bill], detail] = await Promise.all([
    listBills(db, { id }),
    db.bill.findUnique({
      where: { id },
      select: {
        notes: true,
        file: { select: { filename: true, contentType: true } },
        lines: { orderBy: { position: "asc" }, select: { id: true, description: true, amountCents: true, quantityMilli: true, item: { select: { id: true, name: true } }, account: { select: { code: true, name: true } } } },
      },
    }),
  ]);
  if (!bill || !detail) notFound();
  const canEdit = mayEdit(role);
  const live = canEdit && bill.state !== "void";
  const owing = live && bill.openCents > 0;
  const [payments, candidates, funds, lockedThrough, today] = await Promise.all([
    billPayments(db, id),
    owing ? paymentsFor(db, id) : [],
    owing ? paymentFunds(db) : [],
    booksLockedThrough(db, { view: true }),
    companyToday(db),
  ]);
  const closed = isLocked(bill.date, lockedThrough);

  return (
    <div>
      <PageHeader
        title={bill.vendorName}
        subtitle={
          <>
            <Link href="/bills" className="underline underline-offset-3">All bills</Link>
            {closed && bill.state !== "void" && " · Dated in a closed period, so it can't be changed"}
          </>
        }
        actions={
          live && (
            <>
              {!closed && (
                <Button asChild variant="outline">
                  <Link href={`/bills/${id}/edit`}>
                    <Pencil />
                    Change
                  </Link>
                </Button>
              )}
              {bill.paidCents === 0 && <RemoveBillButton id={id} closed={closed} />}
            </>
          )
        }
      />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="gap-6 p-5 sm:p-8">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-muted-foreground">
            <Badge variant={STATE_VARIANT[bill.state]}>{STATE_LABEL[bill.state]}</Badge>
            {bill.number && <span>Bill {bill.number}</span>}
            <span>Dated {formatDate(bill.date)}</span>
            <span>Due {formatDate(bill.dueDate)}</span>
          </div>
          <Table aria-label="What it was for">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-0`}>For</TableHead>
                <TableHead className={`${HEAD} w-32 pr-0 text-right`}>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {detail.lines.map((l) => (
                <TableRow key={l.id} className="hover:bg-transparent">
                  <TableCell className="pl-0 whitespace-normal wrap-break-word">
                    {l.account.code} {l.account.name}
                    {l.item && (
                      <Link href={`/inventory/${l.item.id}`} className="block text-xs underline underline-offset-3">
                        {formatQuantity(l.quantityMilli ?? 0)} × {l.item.name}, into stock
                      </Link>
                    )}
                    {l.description && <span className="block text-xs text-muted-foreground">{l.description}</span>}
                  </TableCell>
                  <TableCell className="pr-0 text-right align-top font-mono"><Money cents={l.amountCents} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter className="bg-transparent">
              <TableRow className="hover:bg-transparent">
                <TableCell className="pl-0">Total</TableCell>
                <TableCell className="pr-0 text-right font-mono"><Money cents={bill.totalCents} /></TableCell>
              </TableRow>
              {bill.paidCents > 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell className="pl-0">{bill.paidCents > bill.totalCents ? "Overpaid" : "Still owed"}</TableCell>
                  <TableCell className="pr-0 text-right font-mono"><Money cents={Math.abs(bill.totalCents - bill.paidCents)} /></TableCell>
                </TableRow>
              )}
            </TableFooter>
          </Table>
          {detail.notes && <p className="text-sm whitespace-pre-line text-muted-foreground wrap-break-word">{detail.notes}</p>}
        </Card>
        <div className="space-y-6">
          <DocumentPayments
            kind="bill"
            documentId={id}
            openCents={bill.openCents}
            payments={payments}
            candidates={candidates}
            funds={funds}
            today={toInputDate(today)}
            canEdit={canEdit}
            actions={{ search: searchPayments, match: matchPayment, record: recordPayment, remove: removePayment }}
          />
          <BillFilePanel id={id} file={detail.file && { filename: shownFilename(detail.file) }} closed={closed} canEdit={canEdit} />
        </div>
      </div>
    </div>
  );
}
