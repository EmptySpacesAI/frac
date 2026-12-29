"use client";

import { runAction } from "@/lib/runAction";
import { useState, useTransition } from "react";
import { CircleAlert, Link2, SearchX } from "lucide-react";
import { toast } from "sonner";
import { matchTransfer, transferCandidatesFor, type CandidateView } from "./journalActions";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { cn } from "@/lib/utils";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

// A difference between the two halves is booked, not absorbed: 4950 Realized
// FX Gain / (Loss) across currencies, 5900 Bank & Card Fees within one.
// lib/transfers.ts → pairTransfer. The window the words give is
// transferCandidatesFor's: five days, a week for a Ramp card payment or
// between Mercury accounts.
export default function MatchTransferButton({ txnId, description }: { txnId: string; description: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [candidates, setCandidates] = useState<CandidateView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // The candidate being matched: only its button shows the spinner.
  const [matching, setMatching] = useState<string | null>(null);
  // Matched, the row is a transfer and this button gives way to Unmatch —
  // in the same update that closes the dialog — so focus goes to the first
  // control left in the row's entry (R-M60).
  const keep = useFocusFallback(() => document.getElementById(`entry-${txnId}`)?.querySelector("button"));

  async function load() {
    setLoading(true);
    setError(null);
    // Each open starts from nothing: a search that fails must not show the
    // last open's candidates, or an empty table, beside its error.
    setCandidates(null);
    const r = await runAction(async () => ({ ok: true as const, candidates: await transferCandidatesFor(txnId) }), {
      quiet: true,
    });
    if (r.ok) setCandidates(r.candidates);
    else setError(r.error);
    setLoading(false);
  }

  function openModal() {
    setOpen(true);
    load();
  }

  function pick(mirrorId: string) {
    if (pending) return;
    setError(null);
    setMatching(mirrorId);
    start(async () => {
      const r = await runAction(() => matchTransfer({ primaryTxnId: txnId, mirrorTxnId: mirrorId }), { quiet: true });
      setMatching(null);
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setOpen(false);
      toast.success("Transfer matched");
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (o) openModal();
        else setOpen(false);
      }}
    >
      <DialogTrigger asChild>
        <Button ref={keep} type="button" variant="outline" size="sm" aria-label={`Match transfer: ${description}`}>
          <Link2 />
          Match transfer…
        </Button>
      </DialogTrigger>

      <DialogContent ref={keep} className="flex max-h-[70vh] flex-col sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Match transfer</DialogTitle>
          <DialogDescription>
            Pick the other half — the opposite direction on a different bank, within 5 days (a week for
            a Ramp card payment, or between two Mercury accounts) and within 25% of the amount. Where the two differ (a wire fee, an FX spread) the
            difference is booked to 5900 Bank &amp; Card Fees, or 4950 Realized FX Gain / (Loss)
            across currencies.
          </DialogDescription>
        </DialogHeader>

        {/* Mounted throughout, so a screen reader hears the search start and
            end; a region that appears with its text is often not read (R-M61). */}
        <p role="status" className="sr-only">
          {loading
            ? "Looking for the other half…"
            : candidates
              ? candidates.length === 0
                ? "No matching candidates found."
                : `${candidates.length} ${candidates.length === 1 ? "candidate" : "candidates"}.`
              : ""}
        </p>

        <div className="-mx-4 min-h-0 flex-1 overflow-y-auto border-t">
          {loading ? (
            <div className="flex items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              <Spinner />
              Loading…
            </div>
          ) : candidates && candidates.length === 0 ? (
            <Empty className="p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchX />
                </EmptyMedia>
                <EmptyTitle>No matching candidates found.</EmptyTitle>
                <EmptyDescription>
                  The other half must be within 25% of this amount, in the opposite direction, on
                  a different bank account, within 5 days (a week for a Ramp card payment, or between
                  two Mercury accounts) — and not a card charge or a pending one.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : !candidates ? null : (
            <Table aria-label="Transfer candidates">
              {/* Headings for a screen reader's table navigation; the columns
                  speak for themselves on screen, so the row takes no room. */}
              <TableHeader className="[&_tr]:border-b-0">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="h-0 p-0">
                    <span className="sr-only">Date</span>
                  </TableHead>
                  <TableHead className="h-0 p-0">
                    <span className="sr-only">Description and bank</span>
                  </TableHead>
                  <TableHead className="h-0 p-0">
                    <span className="sr-only">Amount</span>
                  </TableHead>
                  <TableHead className="h-0 p-0">
                    <span className="sr-only">Match</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {candidates.map((c) => {
                  const positive = c.shownCents > 0;
                  return (
                    <TableRow key={c.id}>
                      <TableCell className="w-24 pl-4 align-top text-muted-foreground">
                        {formatDate(new Date(c.date))}
                      </TableCell>
                      <TableCell className="align-top">
                        <div className="max-w-64 truncate" title={c.description}>
                          {c.description}
                        </div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {c.bankAccountName}
                        </div>
                      </TableCell>
                      <TableCell className={cn("text-right align-top font-mono", positive && "text-positive")}>
                        {formatUSD(c.shownCents, { signed: "always" })}
                        {c.differenceCents > 0 && (
                          <div className="mt-0.5 text-xs font-normal text-muted-foreground">
                            {formatUSD(c.differenceCents)} apart → {c.differenceCode}
                            {c.differenceName ? ` ${c.differenceName}` : ""}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="pr-4 text-right align-top">
                        <Button
                          type="button"
                          size="xs"
                          onClick={() => pick(c.id)}
                          // Not disabled while it runs: focus would drop out
                          // of the dialog if it's refused (R-M60).
                          aria-disabled={pending}
                          // One "Match" per candidate: each says which (D2-16).
                          aria-label={`Match with ${c.description}, ${formatDate(new Date(c.date))}`}
                        >
                          {pending && matching === c.id && <Spinner />}
                          Match
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>

        {error && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
