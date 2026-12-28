import { redirect } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { invoiceDefaults } from "@/lib/invoices";
import { addDays, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import InvoiceForm from "../InvoiceForm";
import { invoiceFormChoices } from "../formData";

export const dynamic = "force-dynamic";
export const metadata = { title: "New invoice" };

export default async function NewInvoicePage({ searchParams }: { searchParams: Promise<{ customer?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  if (!mayEdit(role)) redirect("/invoices");
  const sp = single(await searchParams);
  const [choices, defaults, today] = await Promise.all([invoiceFormChoices(db), invoiceDefaults(db), companyToday(db)]);
  return (
    <div>
      <PageHeader title="New invoice" subtitle="It gets its number when you issue it. A draft is seen by nobody but you." />
      <InvoiceForm
        workspaceId={workspace.id}
        {...choices}
        termsDays={defaults.termsDays}
        invoice={{
          issued: false,
          customerId: choices.customers.find((c) => c.id === sp.customer)?.id ?? "",
          date: toInputDate(today),
          dueDate: toInputDate(addDays(today, defaults.termsDays)),
          notes: defaults.notes ?? "",
          paymentUrl: defaults.paymentUrl ?? "",
          taxName: defaults.taxName ?? "",
          taxRateMilli: defaults.taxRateMilli,
          lines: [],
        }}
      />
    </div>
  );
}
