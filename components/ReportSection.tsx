import Money from "@/components/Money";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";

import type { ReportRow } from "@/lib/reports";

/**
 * One titled block of a statement (Assets, Income, …): account rows and a total.
 * Stack several inside `<Card className="gap-0 py-0">`; `appendRows` takes extra
 * `<TableRow>`s (e.g. current-period earnings) that go before the total. The
 * account's name is each row's header, so a screen reader moving down the
 * amounts says whose each is; rows passed in name theirs with `TableRowHead` too.
 */
export default function ReportSection({
  title,
  rows,
  total,
  emptyText,
  showDivider,
  appendRows,
}: {
  title: string;
  rows: ReportRow[];
  total: number;
  emptyText: string;
  showDivider?: boolean;
  appendRows?: React.ReactNode;
}) {
  const hasContent = rows.length > 0 || !!appendRows;
  return (
    <section className={showDivider ? "border-t" : undefined}>
      <h2 className="border-b bg-muted/50 px-4 py-2 text-xs font-medium text-muted-foreground">
        {title}
      </h2>
      {!hasContent ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <Table aria-label={title}>
          {/* The columns' names, for a screen reader moving through the cells;
              the heading above says what the block is (R-L92). The header row
              stays in the table, collapsed to nothing, with only its text
              hidden: an sr-only thead is taken out of flow, and VoiceOver then
              drops it from the table and the cells lose their headers. */}
          <TableHeader className="[&_tr]:border-0">
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-0 p-0">
                <span className="sr-only">Code</span>
              </TableHead>
              <TableHead className="h-0 p-0">
                <span className="sr-only">Account</span>
              </TableHead>
              <TableHead className="h-0 p-0">
                <span className="sr-only">Amount</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="w-20 pl-4 text-muted-foreground">{r.code}</TableCell>
                <TableRowHead>{r.name}</TableRowHead>
                <TableCell className="w-36 pr-4 text-right font-mono">
                  <Money cents={r.amountCents} />
                </TableCell>
              </TableRow>
            ))}
            {appendRows}
            <TableRow className="border-t hover:bg-transparent">
              <TableCell className="pl-4" />
              <TableRowHead className="font-medium text-muted-foreground">Total {title.toLowerCase()}</TableRowHead>
              <TableCell className="w-36 pr-4 text-right font-mono font-medium">
                <Money cents={total} />
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )}
    </section>
  );
}
