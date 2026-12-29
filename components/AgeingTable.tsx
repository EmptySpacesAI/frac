import Link from "next/link";
import Money from "@/components/Money";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { AGE_BUCKETS, type ageing } from "@/lib/documentMath";
import { cn } from "@/lib/utils";

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

/** What is owed, a row for each customer (or vendor), a column for how late it is. */
export default function AgeingTable({ aged, party, href }: { aged: ReturnType<typeof ageing>; party: string; href: (row: { party: string; partyId: string | null }) => string }) {
  const amount = (cents: number, bucket: number, strong = false) => (
    <TableCell key={bucket} className={cn("text-right font-mono", cents === 0 && "text-muted-foreground", cents > 0 && bucket > 0 && "text-negative", strong && "font-medium")}>
      {cents === 0 ? "—" : <Money cents={cents} />}
    </TableCell>
  );
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <Table aria-label={`Still owed by ${party.toLowerCase()} and age`}>
        <TableHeader className="bg-muted/50">
          <TableRow className="hover:bg-transparent">
            <TableHead className={`${HEAD} pl-4`}>{party}</TableHead>
            {AGE_BUCKETS.map((b) => (
              <TableHead key={b} className={`${HEAD} text-right`}>{b}</TableHead>
            ))}
            <TableHead className={`${HEAD} pr-4 text-right`}>Total</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {aged.rows.map((r) => (
            <TableRow key={r.partyId ?? r.party}>
              {/* Wrapped, not cut short: two long names that begin alike have to be told apart. */}
              <TableRowHead className="max-w-64 pl-4 break-words whitespace-normal">
                <Link href={href(r)} className="hover:underline">{r.party}</Link>
              </TableRowHead>
              {r.buckets.map((c, i) => amount(c, i))}
              <TableCell className="pr-4 text-right font-mono font-medium"><Money cents={r.totalCents} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableRowHead className="pl-4 font-[weight:inherit]">Total</TableRowHead>
            {aged.buckets.map((c, i) => amount(c, i, true))}
            <TableCell className="pr-4 text-right font-mono"><Money cents={aged.totalCents} /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </Card>
  );
}
