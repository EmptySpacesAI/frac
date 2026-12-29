import { redirect } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import BillForm from "../BillForm";
import { billFormChoices } from "../formData";

export const dynamic = "force-dynamic";
export const metadata = { title: "Add a bill" };

export default async function NewBillPage({ searchParams }: { searchParams: Promise<{ vendor?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  if (!mayEdit(role)) redirect("/bills");
  const sp = single(await searchParams);
  const [choices, today] = await Promise.all([billFormChoices(db), companyToday(db)]);
  const day = toInputDate(today);
  return (
    <div>
      <PageHeader title="Add a bill" subtitle="Something you owe. If it is already paid, add it and match the payment." />
      <BillForm
        workspaceId={workspace.id}
        {...choices}
        bill={{ vendorName: sp.vendor?.slice(0, 120) ?? "", number: "", date: day, dueDate: day, notes: "", lines: [] }}
      />
    </div>
  );
}
