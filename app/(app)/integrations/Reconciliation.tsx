"use client";

import { useTransition } from "react";
import Money from "@/components/Money";
import { toast } from "sonner";
import { CircleCheck, Scale } from "lucide-react";
import { formatMoney } from "@/lib/currency";
import { addDays, formatDate, formatDateTime } from "@/lib/period";
import { runAction } from "@/lib/runAction";
import type { ReconciliationRow } from "@/lib/reconcile";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { bookOpeningFromBank } from "./actions";

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

// Do the books match the bank? Each bank account's balance in the books beside
// the balance the bank last reported (lib/reconcile.ts, sweep S9). A gap that
// is history from before the import is one click from an opening balance; any
// other gap is something to look into before trusting cash and runway.
export default function Reconciliation({
  workspaceId,
  rows,
  canEdit,
}: {
  workspaceId: string;
  rows: ReconciliationRow[];
  /** Booking an opening balance changes the books, which a viewer may not: the server refuses, so the button isn't offered. */
  canEdit: boolean;
}) {
  if (rows.length === 0) return null;

  return (
    <section aria-labelledby="recon-title" className="mt-8">
      <div className="mb-2 flex items-center gap-2">
        <Scale className="size-4 text-muted-foreground" aria-hidden />
        <h2 id="recon-title" className="font-medium">
          Books against the bank
        </h2>
      </div>
      <p className="mb-3 text-sm text-muted-foreground">
        Each bank&rsquo;s balance in your books beside the one the bank reported on its last sync. Banks that
        don&rsquo;t report one (any you add by hand, or Meow with a key that lacks accounts:balances) can be set from
        a statement on the account&rsquo;s page.
      </p>
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="Books against the bank">
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              <TableHead className={`${HEAD} pl-4`}>Account</TableHead>
              <TableHead className={`${HEAD} text-right`}>Books</TableHead>
              <TableHead className={`${HEAD} text-right`}>Bank</TableHead>
              <TableHead className={`${HEAD} pr-4 text-right`}>Difference</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const off = r.differenceCents !== null && r.differenceCents !== 0;
              return (
                <TableRow key={r.accountId}>
                  <TableRowHead className="py-3 pl-4 align-top">
                    <div className="font-medium">
                      <span className="mr-2 text-muted-foreground">{r.code}</span>
                      {r.name}
                    </div>
                    {r.bankAsOf && (
                      <div className="text-xs text-muted-foreground">Bank as of {formatDateTime(new Date(r.bankAsOf))}</div>
                    )}
                  </TableRowHead>
                  <TableCell className="py-3 text-right align-top font-mono"><Money cents={r.booksCents} currency={r.currency} /></TableCell>
                  <TableCell className="py-3 text-right align-top font-mono">
                    {r.bankCents === null ? <span className="text-muted-foreground">—</span> : <Money cents={r.bankCents} currency={r.currency} />}
                  </TableCell>
                  <TableCell className="py-3 pr-4 text-right align-top">
                    {r.differenceCents === null ? (
                      <span className="text-xs text-muted-foreground">The bank reports no balance</span>
                    ) : !off ? (
                      <span className="inline-flex items-center gap-1 text-positive">
                        <CircleCheck className="size-3.5" aria-hidden /> Matches
                      </span>
                    ) : (
                      <div className="flex flex-col items-end gap-1.5">
                        <span className="font-mono text-negative"><Money cents={r.differenceCents!} currency={r.currency} /></span>
                        {canEdit && r.currency === "USD" && <BookOpening workspaceId={workspaceId} row={r} />}
                        <span className="max-w-64 text-xs text-muted-foreground">
                          History from before the import, or a row that didn&rsquo;t book. If it&rsquo;s the first, book
                          it; otherwise check the account&rsquo;s ledger against a statement.
                        </span>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>
    </section>
  );
}

/** A signed amount, "−$12.00", where the ledger's own format writes "($12.00)". */
function signedMoney(units: number, currency: string): string {
  return `${units < 0 ? "−" : ""}${formatMoney(Math.abs(units), currency)}`;
}

/**
 * Books one account's difference as an opening balance. Each row's button
 * has its own pending, rather than every row showing busy for one booking,
 * and names its account for a screen reader, since every row's reads alike.
 * aria-disabled while it runs: a disabled button drops the focus it has
 * (R-M60). Once booked the row matches and the button goes, so focus moves on
 * to the main column rather than <body>.
 */
function BookOpening({ workspaceId, row }: { workspaceId: string; row: ReconciliationRow }) {
  const [pending, start] = useTransition();
  const fallback = useFocusFallback();
  const first = row.firstLineDate ? new Date(row.firstLineDate) : null;

  function book() {
    if (pending) return;
    start(async () => {
      const res = await runAction(() => bookOpeningFromBank(workspaceId, row.accountId));
      if (res.ok) toast.success(`Opening balance booked for ${row.name}: ${signedMoney(res.differenceCents, row.currency)}.`);
    });
  }

  return (
    <Button ref={fallback} size="xs" variant="outline" aria-disabled={pending} onClick={book}>
      {pending && <Spinner />}
      Book as opening balance{first ? `, ${formatDate(addDays(first, -1))}` : ""}
      <span className="sr-only">
        {" "}
        for {row.code} {row.name}
      </span>
    </Button>
  );
}
