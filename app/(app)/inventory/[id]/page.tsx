import Link from "next/link";
import { notFound } from "next/navigation";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import Pager from "@/components/Pager";
import StatCard from "@/components/StatCard";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption } from "@/lib/accounts";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { formatQuantity } from "@/lib/documentMath";
import { averageCents, itemMovements, listItems, stockSource, type MovementKind, type MovementRow } from "@/lib/inventory";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { formatDate, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { pageParam, single } from "@/lib/searchParams";
import ItemButton from "../ItemButton";
import { MoveButton, RemoveItemButton, RestoreItemButton, UndoButton } from "./StockActions";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

// The item's own name, so two open tabs can be told apart.
export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const item = await db.item.findUnique({ where: { id: (await params).id }, select: { name: true } });
  return { title: item ? item.name : "Item" };
}

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const PER_PAGE = 50;
const KIND: Record<MovementKind, string> = { PURCHASE: "Came in", SALE: "Sold", COUNT: "Counted" };

export default async function ItemPage({ params, searchParams }: { params: Params; searchParams: Promise<{ page?: string }> }) {
  const { id } = await params;
  const page = pageParam(single(await searchParams).page);
  const { db, workspace, role } = await requireWorkspace();
  const [[item], moves, today, lockedThrough, accounts, lines] = await Promise.all([
    listItems(db, { id }),
    itemMovements(db, id, PER_PAGE + 1, (page - 1) * PER_PAGE),
    companyToday(db),
    booksLockedThrough(db, { view: true }),
    db.account.findMany({ where: { isArchived: false, type: { not: "INCOME" } }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true, isCash: true } }),
    db.item.findUnique({ where: { id }, select: { _count: { select: { movements: true, invoiceLines: true, billLines: true } } } }),
  ]);
  if (!item || !lines) notFound();
  const canEdit = mayEdit(role);
  const unused = lines._count.movements + lines._count.invoiceLines + lines._count.billLines === 0;
  const forDialog = { id, name: item.name, quantityMilli: item.quantityMilli };
  const sources = accounts.filter((a) => stockSource(a) && a.id !== item.inventoryAccountId).map(accountOption);

  return (
    <div>
      <PageHeader
        title={item.name}
        subtitle={
          <>
            <Link href="/inventory" className="underline underline-offset-3">Inventory</Link>
            {item.sku && ` · ${item.sku}`}
          </>
        }
        actions={
          canEdit &&
          (item.isArchived ? (
            <RestoreItemButton id={id} />
          ) : (
            <>
              <ItemButton workspaceId={workspace.id} item={{ id, name: item.name, sku: item.sku, unitPriceCents: item.unitPriceCents }} />
              <RemoveItemButton id={id} unused={unused} />
            </>
          ))
        }
      />
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="In stock" value={formatQuantity(item.quantityMilli)} emphasized />
        <StatCard label="Worth, at cost" value={<Money cents={item.valueCents} />} />
        <StatCard label="Average cost" value={item.quantityMilli > 0 ? <Money cents={averageCents(item)} /> : "—"} />
        <StatCard label="Sells for" value={<Money cents={item.unitPriceCents} />} />
      </div>
      {canEdit && !item.isArchived && (
        <div className="mb-6 flex flex-wrap gap-2">
          {(["add", "sell", "count"] as const).map((kind) => (
            <MoveButton key={kind} kind={kind} item={forDialog} today={toInputDate(today)} accounts={kind === "add" ? sources : []} />
          ))}
        </div>
      )}
      <Card className="gap-0 overflow-hidden py-0">
        {moves.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">Nothing has come in or gone out yet.</p>
        ) : (
          <Table aria-label="What came in and went out">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Date</TableHead>
                <TableHead className={HEAD}>What</TableHead>
                <TableHead className={`${HEAD} text-right`}>Quantity</TableHead>
                <TableHead className={`${HEAD} text-right`}>At cost</TableHead>
                <TableHead className={HEAD}>In the books</TableHead>
                <TableHead className={`${HEAD} w-12 pr-4`}><span className="sr-only">Undo</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {moves.slice(0, PER_PAGE).map((m) => (
                <TableRow key={m.id} className={m.undone ? "text-muted-foreground" : undefined}>
                  <TableCell className="pl-4 whitespace-nowrap text-muted-foreground">{formatDate(m.date)}</TableCell>
                  <TableCell className="max-w-72">
                    <What m={m} />
                    {m.undone && <Badge variant="outline" className="ml-2">Undone</Badge>}
                    {m.note && <span className="block truncate text-xs text-muted-foreground">{m.note}</span>}
                  </TableCell>
                  <TableCell className="text-right font-mono whitespace-nowrap">{m.quantityMilli > 0 ? "+" : ""}{formatQuantity(m.quantityMilli)}</TableCell>
                  <TableCell className="text-right font-mono"><Money cents={m.costCents} /></TableCell>
                  <TableCell className="whitespace-nowrap">
                    {m.entryMemo ? (
                      <Link href={`/journal?${new URLSearchParams({ from: toInputDate(m.date), to: toInputDate(m.date), q: m.entryMemo })}`} className="underline underline-offset-3">See the entry</Link>
                    ) : (
                      <span className="text-muted-foreground">{m.bill ? "With the bill" : "—"}</span>
                    )}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    {canEdit && !m.undone && !m.invoice && !m.bill && (
                      <UndoButton id={m.id} what={`${KIND[m.kind]}, ${formatDate(m.date)}`} closed={isLocked(m.date, lockedThrough)} />
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
      <Pager page={page} hasMore={moves.length > PER_PAGE} href={(p) => `/inventory/${id}?page=${p}`} />
    </div>
  );
}

function What({ m }: { m: MovementRow }) {
  if (m.invoice) return <Link href={`/invoices/${m.invoice.id}`} className="hover:underline">{KIND[m.kind]} on {m.invoice.number}</Link>;
  if (m.bill) return <Link href={`/bills/${m.bill.id}`} className="hover:underline">{KIND[m.kind]} on a bill from {m.bill.vendorName}</Link>;
  return <>{KIND[m.kind]}</>;
}
