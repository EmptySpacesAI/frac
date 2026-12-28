import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Download, Pencil } from "lucide-react";
import InvoiceDocument from "@/components/invoices/InvoiceDocument";
import DocumentPayments from "@/components/DocumentPayments";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { originFromHeaders } from "@/lib/auth/constants";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { paymentFunds } from "@/lib/documentPayments";
import { canEmailInvoices } from "@/lib/invoiceEmail";
import { invoiceLinkToken, invoicePath } from "@/lib/invoiceLinks";
import { depositsFor, invoicePayments, invoiceView } from "@/lib/invoices";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { formatDateTime, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { matchPayment, recordPayment, removePayment, searchDeposits } from "../actions";
import InvoiceActions from "./InvoiceActions";

export const dynamic = "force-dynamic";

/** The invoice's own number, so several open in tabs, or in the history, can be told apart. */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db } = await requireWorkspace();
  const i = await db.invoice.findUnique({ where: { id }, select: { number: true, customer: { select: { name: true } } } });
  return { title: i ? (i.number ? `Invoice ${i.number}` : `Draft invoice for ${i.customer.name}`) : "Invoice" };
}

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace, role } = await requireWorkspace();
  const [view, row] = await Promise.all([
    invoiceView(db, id, workspace.name),
    db.invoice.findUnique({ where: { id }, select: { emailedAt: true, customer: { select: { email: true } } } }),
  ]);
  if (!view || !row) notFound();
  const canEdit = mayEdit(role);
  const draft = view.state === "draft";
  const owing = canEdit && !draft && view.state !== "void" && view.paidCents < view.totalCents;
  const [payments, deposits, funds, token, lockedThrough, today, h] = await Promise.all([
    invoicePayments(db, id),
    owing ? depositsFor(db, id) : [],
    owing ? paymentFunds(db) : [],
    canEdit && !draft ? invoiceLinkToken(db, id) : null,
    booksLockedThrough(db, { view: true }),
    companyToday(db),
    headers(),
  ]);
  const closed = isLocked(view.date, lockedThrough);

  return (
    <div>
      <PageHeader
        title={view.number ? `Invoice ${view.number}` : "Draft invoice"}
        subtitle={
          <>
            <Link href="/invoices" className="underline underline-offset-3">All invoices</Link>
            {row.emailedAt && ` · Emailed ${formatDateTime(row.emailedAt)}`}
            {closed && !draft && " · Dated in a closed period, so it can't be changed"}
          </>
        }
        actions={
          <>
            <Button asChild variant="outline">
              <a href={`/api/invoices/${id}/pdf`} download>
                <Download />
                PDF
              </a>
            </Button>
            {canEdit && (
            <>
              {view.state !== "void" && !(closed && !draft) && (
                <Button asChild variant="outline">
                  <Link href={`/invoices/${id}/edit`}>
                    <Pencil />
                    Change
                  </Link>
                </Button>
              )}
              <InvoiceActions
                id={id}
                state={view.state}
                hasPayments={view.paidCents > 0}
                closed={closed}
                linkUrl={token ? `${originFromHeaders(h)}${invoicePath(token)}` : null}
                email={canEmailInvoices() ? { to: row.customer.email, sent: !!row.emailedAt } : null}
              />
            </>
            )}
          </>
        }
      />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="gap-0 py-0">
          <InvoiceDocument invoice={view} />
        </Card>
        {!draft && (
          <DocumentPayments
            kind="invoice"
            documentId={id}
            openCents={view.state === "void" ? 0 : Math.max(0, view.totalCents - view.paidCents)}
            payments={payments}
            candidates={deposits}
            funds={funds}
            today={toInputDate(today)}
            canEdit={canEdit}
            actions={{ search: searchDeposits, match: matchPayment, record: recordPayment, remove: removePayment }}
          />
        )}
      </div>
    </div>
  );
}
