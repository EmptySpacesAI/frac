import Link from "next/link";
import { FileText, Plus } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import Pager from "@/components/Pager";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import SubNav, { INVOICE_PAGES } from "@/components/SubNav";
import { STATE_VARIANT } from "@/components/invoices/InvoiceDocument";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { STATE_LABEL } from "@/lib/documentMath";
import { invoiceDefaults, invoiceSummary, listInvoices } from "@/lib/invoices";
import { formatDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { pageParam, single } from "@/lib/searchParams";
import InvoiceSettingsButton from "./InvoiceSettingsButton";

export const dynamic = "force-dynamic";
export const metadata = { title: "Invoices" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const PER_PAGE = 50;

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ page?: string; customer?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const sp = single(await searchParams);
  const page = pageParam(sp.page);
  const customer = sp.customer ? await db.customer.findUnique({ where: { id: sp.customer }, select: { id: true, name: true } }) : null;
  const where = customer ? { customerId: customer.id } : {};
  // One page of them, and one more to know whether there is a next. The
  // figures above the list cover every invoice, so they are worked out apart.
  const [listed, summary, defaults] = await Promise.all([
    listInvoices(db, where, { skip: (page - 1) * PER_PAGE, take: PER_PAGE + 1 }),
    invoiceSummary(db, where),
    invoiceDefaults(db),
  ]);
  const shown = listed.slice(0, PER_PAGE);
  const canEdit = mayEdit(role);

  return (
    <div>
      <PageHeader
        title={customer ? `Invoices to ${customer.name}` : "Invoices"}
        subtitle={`${summary.count} ${summary.count === 1 ? "invoice" : "invoices"}`}
        actions={
          canEdit && (
            <>
              <InvoiceSettingsButton workspaceId={workspace.id} defaults={defaults} />
              <Button asChild>
                <Link href={customer ? `/invoices/new?customer=${customer.id}` : "/invoices/new"}>
                  <Plus />
                  New invoice
                </Link>
              </Button>
            </>
          )
        }
      />
      <SubNav label="Invoices" items={INVOICE_PAGES} current="/invoices" />
      {customer && (
        <p className="mb-6 text-sm">
          <Link href="/invoices" className="underline underline-offset-3">Show every customer&rsquo;s</Link>
        </p>
      )}

      {summary.count === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FileText />
              </EmptyMedia>
              <EmptyTitle>{customer ? `No invoices to ${customer.name} yet` : "No invoices yet"}</EmptyTitle>
              <EmptyDescription>
                {customer
                  ? "Nothing has been written for this customer. Your other invoices are under Show every customer's."
                  : "Write one, send your customer its link, and match the deposit when they pay. Your cash books don’t change until the money moves."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>
            What you have billed. An invoice is paid by the deposit that paid it, which is already in your books, so nothing
            is counted twice.
          </ReportIntro>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <StatCard label="Still owed to you" value={<Money cents={summary.openCents} />} emphasized />
            <StatCard label="Overdue" value={<Money cents={summary.overdueCents} />} />
            <StatCard label="Drafts" value={summary.drafts} />
          </div>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Invoices">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>Number</TableHead>
                  <TableHead className={HEAD}>Customer</TableHead>
                  <TableHead className={HEAD}>Dated</TableHead>
                  <TableHead className={HEAD}>Due</TableHead>
                  <TableHead className={HEAD}>Status</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Total</TableHead>
                  <TableHead className={`${HEAD} pr-4 text-right`}>Still owed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="pl-4 font-medium">
                      <Link href={`/invoices/${r.id}`} className="hover:underline">{r.number ?? "Draft"}</Link>
                    </TableCell>
                    <TableCell className="max-w-56 truncate" title={r.customer}>{r.customer}</TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{formatDate(r.date)}</TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{formatDate(r.dueDate)}</TableCell>
                    <TableCell><Badge variant={STATE_VARIANT[r.state]}>{STATE_LABEL[r.state]}</Badge></TableCell>
                    <TableCell className="text-right font-mono"><Money cents={r.totalCents} /></TableCell>
                    <TableCell className="pr-4 text-right font-mono">{r.openCents ? <Money cents={r.openCents} /> : <span className="text-muted-foreground">—</span>}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <Pager
            page={page}
            hasMore={listed.length > PER_PAGE}
            href={(p) => `/invoices?${new URLSearchParams({ ...(customer ? { customer: customer.id } : {}), page: String(p) })}`}
          />
        </>
      )}
    </div>
  );
}
