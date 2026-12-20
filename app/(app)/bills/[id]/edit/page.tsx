import { notFound, redirect } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { toInputDate } from "@/lib/period";
import BillForm from "../../BillForm";
import { billFormChoices } from "../../formData";

export const dynamic = "force-dynamic";
export const metadata = { title: "Change a bill" };

export default async function EditBillPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace, role } = await requireWorkspace();
  const b = await db.bill.findUnique({
    where: { id },
    select: {
      vendorName: true, number: true, status: true, date: true, dueDate: true, notes: true,
      lines: { orderBy: { position: "asc" }, select: { description: true, amountCents: true, accountId: true, itemId: true, quantityMilli: true } },
    },
  });
  if (!b) notFound();
  if (role === "VIEWER" || b.status === "VOID") redirect(`/bills/${id}`);
  return (
    <div>
      <PageHeader title={`Change the bill from ${b.vendorName}`} />
      <BillForm
        workspaceId={workspace.id}
        {...(await billFormChoices(db, b.lines.map((l) => l.itemId)))}
        bill={{
          id, vendorName: b.vendorName, number: b.number ?? "", date: toInputDate(b.date), dueDate: toInputDate(b.dueDate), notes: b.notes ?? "",
          lines: b.lines.map(({ description, amountCents, accountId, itemId, quantityMilli }) => ({ description, amountCents, accountId, itemId, quantityMilli })),
        }}
      />
    </div>
  );
}
