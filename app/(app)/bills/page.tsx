import Link from "next/link";
import { Paperclip, Plus, ReceiptText } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import Pager from "@/components/Pager";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import SubNav, { BILL_PAGES } from "@/components/SubNav";
import { STATE_VARIANT } from "@/components/invoices/InvoiceDocument";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { listBills, vendorKey } from "@/lib/bills";
import { STATE_LABEL } from "@/lib/documentMath";
import { formatDate } from "@/lib/period";
import { pageParam, single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bills" };

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";
const PER_PAGE = 50;

export default async function BillsPage({ searchParams }: { searchParams: Promise<{ page?: string; vendor?: string }> }) {
  const { db, role } = await requireWorkspace();
  const sp = single(await searchParams);
  const page = pageParam(sp.page);
  const vendor = sp.vendor?.trim().slice(0, 120) || null;
  const all = await listBills(db);
  const rows = vendor ? all.filter((r) => vendorKey(r.vendorName) === vendorKey(vendor)) : all;
  const open = rows.reduce((s, r) => s + r.openCents, 0);
  const overdue = rows.filter((r) => r.state === "overdue").reduce((s, r) => s + r.openCents, 0);
  const next = rows.filter((r) => r.openCents > 0).sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())[0];
  const shown = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  return (
    <div>
      <PageHeader
        title={vendor ? `Bills from ${rows[0]?.vendorName ?? vendor}` : "Bills"}
        subtitle={`${rows.length} ${rows.length === 1 ? "bill" : "bills"}`}
        actions={
          role !== "VIEWER" && (
            <Button asChild>
              <Link href={vendor ? `/bills/new?vendor=${encodeURIComponent(rows[0]?.vendorName ?? vendor)}` : "/bills/new"}>
                <Plus />
                Add a bill
              </Link>
            </Button>
          )
        }
      />
      <SubNav label="Bills" items={BILL_PAGES} current="/bills" />
      {vendor && (
        <p className="mb-6 text-sm">
          <Link href="/bills" className="underline underline-offset-3">Show every vendor&rsquo;s</Link>
        </p>
      )}

      {rows.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ReceiptText />
              </EmptyMedia>
              <EmptyTitle>No bills yet</EmptyTitle>
              <EmptyDescription>
                Add what you owe and when it is due, and match the bank payment when you pay it. Your cash books don&rsquo;t
                change until the money moves.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>
            What others have billed you. A bill is paid by the bank or card payment that paid it, which is already in your
            books, so nothing is counted twice.
          </ReportIntro>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <StatCard label="You still owe" value={<Money cents={open} />} emphasized />
            <StatCard label="Overdue" value={<Money cents={overdue} />} />
            <StatCard label="Next due" value={next ? formatDate(next.dueDate) : "Nothing"} />
          </div>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Bills">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>From</TableHead>
                  <TableHead className={HEAD}>Number</TableHead>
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
                    <TableCell className="max-w-56 truncate pl-4 font-medium">
                      <Link href={`/bills/${r.id}`} className="hover:underline">{r.vendorName}</Link>
                      {r.hasFile && <Paperclip aria-label="Has a file" className="ml-1.5 inline size-3.5 text-muted-foreground" />}
                    </TableCell>
                    <TableCell className="max-w-40 truncate text-muted-foreground">{r.number ?? "—"}</TableCell>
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
            hasMore={rows.length > page * PER_PAGE}
            href={(p) => `/bills?${new URLSearchParams({ ...(vendor ? { vendor } : {}), page: String(p) })}`}
          />
        </>
      )}
    </div>
  );
}
