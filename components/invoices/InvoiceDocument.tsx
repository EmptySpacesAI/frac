import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import Money from "@/components/Money";
import { formatQuantity, formatTaxRate, STATE_LABEL, type DocumentState } from "@/lib/documentMath";
import type { InvoiceView } from "@/lib/invoices";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

export const STATE_VARIANT: Record<DocumentState, "secondary" | "positive" | "warning" | "destructive" | "outline"> = {
  draft: "outline",
  open: "secondary",
  part: "secondary",
  paid: "positive",
  overdue: "destructive",
  void: "outline",
};

function Total({ label, cents, strong }: { label: string; cents: number; strong?: boolean }) {
  return (
    <div className={`flex justify-between gap-8 ${strong ? "border-t pt-2 font-medium" : "text-muted-foreground"}`}>
      <dt>{label}</dt>
      <dd className="font-mono tabular-nums">
        <Money cents={cents} signed />
      </dd>
    </div>
  );
}

/** An invoice as its customer reads it: the same on the owner's page and behind the public link. */
export default function InvoiceDocument({ invoice: i, heading: Heading = "h2" }: { invoice: InvoiceView; heading?: "h1" | "h2" }) {
  const open = Math.max(0, i.totalCents - i.paidCents);
  const over = Math.max(0, i.paidCents - i.totalCents);
  return (
    <article className="space-y-8 p-5 sm:p-8">
      <header className="flex flex-wrap items-start justify-between gap-6">
        <div className="min-w-0 flex-1 basis-56">
          <p className="font-heading text-lg font-semibold wrap-break-word">{i.company}</p>
          {i.fromDetails && <p className="mt-1 text-sm whitespace-pre-line text-muted-foreground wrap-break-word">{i.fromDetails}</p>}
        </div>
        <div className="space-y-1 sm:text-right">
          <div className="flex items-center gap-2 sm:justify-end">
            <Heading className="font-heading text-lg font-semibold">{i.number ? `Invoice ${i.number}` : "Invoice"}</Heading>
            <Badge variant={STATE_VARIANT[i.state]}>{STATE_LABEL[i.state]}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">Dated {formatDate(i.date)}</p>
          <p className="text-sm text-muted-foreground">Due {formatDate(i.dueDate)}</p>
        </div>
      </header>

      <div>
        <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Bill to</p>
        <p className="mt-1 text-sm font-medium wrap-break-word">{i.billToName}</p>
        {i.billToAddress && <p className="text-sm whitespace-pre-line text-muted-foreground wrap-break-word">{i.billToAddress}</p>}
      </div>

      <Table aria-label="Invoice lines">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={`${HEAD} pl-0`}>Description</TableHead>
            <TableHead className={`${HEAD} hidden w-20 text-right sm:table-cell`}>Qty</TableHead>
            <TableHead className={`${HEAD} hidden w-28 text-right sm:table-cell`}>Price</TableHead>
            <TableHead className={`${HEAD} w-24 pr-0 sm:w-32 text-right`}>Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {i.lines.map((l, n) => (
            <TableRow key={n} className="hover:bg-transparent">
              <TableCell className="pl-0 whitespace-pre-line wrap-break-word">
                {l.description}
                {i.taxCents > 0 && !l.taxable && <span className="text-xs text-muted-foreground"> · no tax</span>}
                {/* A phone has no room for four columns, and the amount is the one that mustn't scroll away. */}
                <span className="block text-xs text-muted-foreground sm:hidden">
                  {formatQuantity(l.quantityMilli)} × {formatUSD(l.unitPriceCents)}
                </span>
              </TableCell>
              <TableCell className="hidden text-right align-top font-mono sm:table-cell">{formatQuantity(l.quantityMilli)}</TableCell>
              <TableCell className="hidden text-right align-top font-mono sm:table-cell">
                <Money cents={l.unitPriceCents} />
              </TableCell>
              <TableCell className="pr-0 text-right font-mono align-top">
                <Money cents={l.amountCents} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <dl className="ml-auto max-w-xs space-y-2 text-sm">
        {i.taxCents > 0 && (
          <>
            <Total label="Subtotal" cents={i.subtotalCents} />
            <Total label={`${i.taxName ?? "Sales tax"} (${formatTaxRate(i.taxRateMilli)}%)`} cents={i.taxCents} />
          </>
        )}
        <Total label="Total" cents={i.totalCents} strong />
        {i.paidCents > 0 && (
          <>
            <Total label="Paid" cents={-i.paidCents} />
            {over > 0 ? <Total label="Overpaid" cents={over} strong /> : <Total label="Still owed" cents={open} strong />}
          </>
        )}
      </dl>

      {i.notes && <p className="text-sm whitespace-pre-line text-muted-foreground wrap-break-word">{i.notes}</p>}
    </article>
  );
}
