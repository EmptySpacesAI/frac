import { PartyPopper } from "lucide-react";
import AgeingTable from "@/components/AgeingTable";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import SubNav, { BILL_PAGES } from "@/components/SubNav";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireWorkspace } from "@/lib/auth/workspace";
import { billsOwed } from "@/lib/bills";
import { companyToday } from "@/lib/companyClock";
import { formatDate } from "@/lib/period";

export const dynamic = "force-dynamic";
export const metadata = { title: "What you owe" };

export default async function BillsOwedPage() {
  const { db } = await requireWorkspace();
  const [aged, today] = await Promise.all([billsOwed(db), companyToday(db)]);
  return (
    <div>
      <PageHeader title="What you owe" subtitle={`As of ${formatDate(today)}`} />
      <SubNav label="Bills" items={BILL_PAGES} current="/bills/owed" />
      {aged.rows.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><PartyPopper /></EmptyMedia>
              <EmptyTitle>You owe nobody anything</EmptyTitle>
              <EmptyDescription>Every bill you have added is paid.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>What is still unpaid on your bills, by how many days past its due date it is.</ReportIntro>
          <AgeingTable aged={aged} party="Vendor" href={(r) => `/bills?vendor=${encodeURIComponent(r.party)}`} />
        </>
      )}
    </div>
  );
}
