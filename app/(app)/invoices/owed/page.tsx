import { PartyPopper } from "lucide-react";
import AgeingTable from "@/components/AgeingTable";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import SubNav, { INVOICE_PAGES } from "@/components/SubNav";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { ageing } from "@/lib/documentMath";
import { listInvoices } from "@/lib/invoices";
import { formatDate } from "@/lib/period";

export const dynamic = "force-dynamic";
export const metadata = { title: "Who owes you" };

export default async function OwedPage() {
  const { db } = await requireWorkspace();
  const [rows, today] = await Promise.all([listInvoices(db, { status: "ISSUED" }), companyToday(db)]);
  const aged = ageing(
    rows.filter((r) => r.openCents > 0).map((r) => ({ party: r.customer, partyId: r.customerId, dueDate: r.dueDate, openCents: r.openCents })),
    today
  );
  return (
    <div>
      <PageHeader title="Who owes you" subtitle={`As of ${formatDate(today)}`} />
      <SubNav label="Invoices" items={INVOICE_PAGES} current="/invoices/owed" />
      {aged.rows.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><PartyPopper /></EmptyMedia>
              <EmptyTitle>Nobody owes you anything</EmptyTitle>
              <EmptyDescription>Every invoice you have issued is paid.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>
            What is still unpaid on the invoices you have issued, by how many days past its due date it is. The further right,
            the sooner to call.
          </ReportIntro>
          <AgeingTable aged={aged} party="Customer" href={(r) => `/invoices?customer=${r.partyId}`} />
        </>
      )}
    </div>
  );
}
