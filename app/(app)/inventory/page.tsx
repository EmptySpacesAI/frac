import { Fragment } from "react";
import Link from "next/link";
import { Boxes, Info } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatQuantity } from "@/lib/documentMath";
import { averageCents, inventoryTie, listItems } from "@/lib/inventory";
import { formatUSD } from "@/lib/money";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import ItemButton from "./ItemButton";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inventory" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

export default async function InventoryPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const archived = single(await searchParams).archived === "1";
  const all = await listItems(db);
  const items = archived ? all : all.filter((i) => !i.isArchived);
  const tie = all.length ? await inventoryTie(db, all) : null;
  const add = mayEdit(role) && <ItemButton workspaceId={workspace.id} />;
  // What the cash books have yet to see: stock on bills that aren't paid, or whose payment is filed elsewhere.
  const misfiled = tie ? tie.misfiled.reduce((s, b) => s + b.cents, 0) : 0;
  const unpaid = tie ? tie.accrualCents - tie.cashCents - misfiled : 0;
  const off = tie ? tie.accrualCents - tie.stockCents : 0;

  return (
    <div>
      <PageHeader title="Inventory" subtitle={`${items.length} ${items.length === 1 ? "item" : "items"}`} actions={all.length > 0 && add} />
      {!tie ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><Boxes /></EmptyMedia>
              <EmptyTitle>Nothing to sell yet</EmptyTitle>
              <EmptyDescription>
                Add what you buy to sell. What it cost waits on the balance sheet until it sells, and becomes a cost on the day
                it does.
              </EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>
            What you have to sell, at what it cost you on average. Stock comes in on a <Link href="/bills/new" className="underline underline-offset-3">bill</Link> or
            by hand, and goes out on an <Link href="/invoices/new" className="underline underline-offset-3">invoice</Link> or by hand. Its cost is booked on
            the day it goes.
          </ReportIntro>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <StatCard label="In stock, at cost" value={<Money cents={tie.stockCents} />} emphasized />
            <StatCard label="On the balance sheet (cash)" value={<Money cents={tie.cashCents} />} />
            <StatCard label="Not in the cash books yet" value={<Money cents={unpaid} />}>On bills you haven&rsquo;t paid</StatCard>
          </div>
          {misfiled !== 0 && (
            <Alert className="mb-6">
              <Info />
              <AlertDescription>
                <span>
                  {formatUSD(misfiled)} of stock was paid for with money filed to another account, so the cash books count it as a cost
                  already, and will again when it sells. Take the payment off the bill and match it again with “File the payment by this
                  bill&rsquo;s lines” ticked:{" "}
                  {tie.misfiled.slice(0, 5).map((b, i) => (
                    <Fragment key={b.billId}>
                      {i > 0 && ", "}
                      <Link href={`/bills/${b.billId}`} className="underline underline-offset-3">{b.vendorName}</Link>
                    </Fragment>
                  ))}
                  {tie.misfiled.length > 5 && ` and ${tie.misfiled.length - 5} more`}.
                </span>
              </AlertDescription>
            </Alert>
          )}
          {off !== 0 && (
            <Alert className="mb-6">
              <Info />
              <AlertDescription>
                The balance sheet has {formatUSD(Math.abs(off))} {off > 0 ? "more" : "less"} in Inventory than the stock here comes to, paid or not.{" "}
                {off > 0
                  ? "Something was filed to Inventory without being added as stock, or a payment of a bill wasn't matched to it."
                  : "Stock was added as already filed to Inventory, and its purchase is filed somewhere else."}
              </AlertDescription>
            </Alert>
          )}
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Items">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>Item</TableHead>
                  <TableHead className={`${HEAD} hidden sm:table-cell`}>SKU</TableHead>
                  <TableHead className={`${HEAD} text-right`}>In stock</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Average cost</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Worth, at cost</TableHead>
                  <TableHead className={`${HEAD} pr-4 text-right`}>Sells for</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell className="max-w-40 truncate pl-4 font-medium sm:max-w-64">
                      <Link href={`/inventory/${i.id}`} title={i.name} className="hover:underline">{i.name}</Link>
                      {i.isArchived && <Badge variant="outline" className="ml-2">Archived</Badge>}
                    </TableCell>
                    <TableCell title={i.sku ?? undefined} className="hidden max-w-40 truncate text-muted-foreground sm:table-cell">{i.sku ?? "—"}</TableCell>
                    <TableCell className="text-right font-mono">{formatQuantity(i.quantityMilli)}</TableCell>
                    <TableCell className="text-right font-mono">{i.quantityMilli > 0 ? <Money cents={averageCents(i)} /> : <span className="text-muted-foreground">—</span>}</TableCell>
                    <TableCell className="text-right font-mono"><Money cents={i.valueCents} /></TableCell>
                    <TableCell className="pr-4 text-right font-mono"><Money cents={i.unitPriceCents} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          {all.some((i) => i.isArchived) && (
            <p className="mt-3 text-sm">
              <Link href={archived ? "/inventory" : "/inventory?archived=1"} className="underline underline-offset-3">
                {archived ? "Hide archived items" : "Show archived items"}
              </Link>
            </p>
          )}
        </>
      )}
    </div>
  );
}
