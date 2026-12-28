import { notFound, redirect } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { mayEdit } from "@/lib/roles";
import { invoiceDefaults } from "@/lib/invoices";
import { toInputDate } from "@/lib/period";
import InvoiceForm from "../../InvoiceForm";
import { invoiceFormChoices } from "../../formData";

export const dynamic = "force-dynamic";

/** Which invoice the tab is changing: several open at once would all read alike. */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db } = await requireWorkspace();
  const i = await db.invoice.findUnique({ where: { id }, select: { number: true, customer: { select: { name: true } } } });
  return { title: i ? `Change ${i.number ? `invoice ${i.number}` : `the draft for ${i.customer.name}`}` : "Change an invoice" };
}

export default async function EditInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace, role } = await requireWorkspace();
  const i = await db.invoice.findUnique({
    where: { id },
    include: {
      lines: { orderBy: { position: "asc" }, select: { description: true, quantityMilli: true, unitPriceCents: true, accountId: true, taxable: true, itemId: true } },
    },
  });
  if (!i) notFound();
  if (!mayEdit(role) || i.status === "VOID") redirect(`/invoices/${id}`);
  const [choices, defaults] = await Promise.all([invoiceFormChoices(db, i.customerId, i.lines.map((l) => l.itemId)), invoiceDefaults(db)]);
  const issued = i.status === "ISSUED";
  return (
    <div>
      <PageHeader
        title={issued ? `Change invoice ${i.number}` : "Change a draft"}
        subtitle={issued ? "The customer's link shows the change at once. Tell them if they have already read it." : undefined}
      />
      <InvoiceForm
        workspaceId={workspace.id}
        {...choices}
        termsDays={defaults.termsDays}
        invoice={{
          id, seen: i.updatedAt.toISOString(), issued, customerId: i.customerId, date: toInputDate(i.date), dueDate: toInputDate(i.dueDate), notes: i.notes ?? "",
          paymentUrl: i.paymentUrl ?? "", taxName: i.taxName ?? "", taxRateMilli: i.taxRateMilli,
          lines: i.lines.map(({ description, quantityMilli, unitPriceCents, accountId, taxable, itemId }) => ({ description, quantityMilli, unitPriceCents, accountId, taxable, itemId })),
        }}
      />
    </div>
  );
}
