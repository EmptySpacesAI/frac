import Link from "next/link";
import { Users } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import SubNav, { INVOICE_PAGES } from "@/components/SubNav";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { listInvoices } from "@/lib/invoices";
import CustomerButton from "../CustomerButton";
import { RemoveCustomerButton, RestoreCustomerButton } from "./CustomerRowButtons";

export const dynamic = "force-dynamic";
export const metadata = { title: "Customers" };

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

export default async function CustomersPage() {
  const { db, workspace, role } = await requireWorkspace();
  const [customers, rows] = await Promise.all([
    db.customer.findMany({
      orderBy: [{ isArchived: "asc" }, { name: "asc" }],
      select: { id: true, name: true, email: true, address: true, isArchived: true },
    }),
    listInvoices(db),
  ]);
  const sums = new Map<string, { n: number; open: number }>();
  for (const r of rows) {
    const s = sums.get(r.customerId) ?? { n: 0, open: 0 };
    sums.set(r.customerId, { n: s.n + 1, open: s.open + r.openCents });
  }
  const canEdit = role !== "VIEWER";
  return (
    <div>
      <PageHeader
        title="Customers"
        subtitle={`${customers.length} ${customers.length === 1 ? "customer" : "customers"}`}
        actions={canEdit && <CustomerButton workspaceId={workspace.id} />}
      />
      <SubNav label="Invoices" items={INVOICE_PAGES} current="/invoices/customers" />
      {customers.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><Users /></EmptyMedia>
              <EmptyTitle>No customers yet</EmptyTitle>
              <EmptyDescription>Add the people and companies you send invoices to.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Customers">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Name</TableHead>
                <TableHead className={HEAD}>Email</TableHead>
                <TableHead className={`${HEAD} text-right`}>Invoices</TableHead>
                <TableHead className={`${HEAD} text-right`}>Still owed</TableHead>
                <TableHead className="pr-4"><span className="sr-only">Change</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {customers.map((c) => {
                const s = sums.get(c.id);
                return (
                  <TableRow key={c.id}>
                    <TableCell className="max-w-64 truncate pl-4 font-medium">
                      <Link href={`/invoices?customer=${c.id}`} className="hover:underline">{c.name}</Link>
                      {c.isArchived && <Badge variant="outline" className="ml-2">Archived</Badge>}
                    </TableCell>
                    <TableCell className="max-w-56 truncate text-muted-foreground">{c.email ?? "—"}</TableCell>
                    <TableCell className="text-right font-mono">{s?.n ?? 0}</TableCell>
                    <TableCell className="text-right font-mono">{s?.open ? <Money cents={s.open} /> : <span className="text-muted-foreground">—</span>}</TableCell>
                    <TableCell className="pr-4">
                      {canEdit && (
                        <div className="flex justify-end gap-1">
                          {c.isArchived ? (
                            <RestoreCustomerButton id={c.id} name={c.name} />
                          ) : (
                            <>
                              <CustomerButton workspaceId={workspace.id} customer={c} />
                              <RemoveCustomerButton id={c.id} name={c.name} hasInvoices={!!s?.n} />
                            </>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
