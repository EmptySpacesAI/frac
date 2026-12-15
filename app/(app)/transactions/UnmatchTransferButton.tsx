"use client";

import { useState, useTransition } from "react";
import { Unlink2 } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { unmatchTransfer } from "./journalActions";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";

// The way back from "Match transfer": both halves come back as ordinary
// transactions, each re-booked through the current rules.
export default function UnmatchTransferButton({ txnId, description }: { txnId: string; description: string }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  // Unmatched, the row is no transfer and this gives way to Match, in the
  // update that closes the dialog: focus goes to what's left in the row's
  // entry (R-M60).
  const keep = useFocusFallback(() => document.getElementById(`entry-${txnId}`)?.querySelector("button"));

  function unmatch() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => unmatchTransfer({ transactionId: txnId }));
      if (!r.ok) return;
      setOpen(false);
      toast.success("Transfer unmatched — both halves are back as ordinary transactions.");
    });
  }

  return (
    <AlertDialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
      <AlertDialogTrigger asChild>
        <Button ref={keep} type="button" variant="outline" size="sm" aria-label={`Unmatch transfer: ${description}`}>
          <Unlink2 />
          Unmatch transfer…
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent ref={keep}>
        <AlertDialogHeader>
          <AlertDialogTitle>Unmatch this transfer?</AlertDialogTitle>
          <AlertDialogDescription>
            The two halves go back to being an outflow and an inflow, each categorised on its own
            again. You can match them afresh afterwards.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep matched</AlertDialogCancel>
          <AlertDialogAction
            // Not disabled while it runs, so focus stays put if it's refused (R-M60).
            aria-disabled={pending}
            onClick={(e) => {
              e.preventDefault();
              unmatch();
            }}
          >
            {pending && <Spinner />}
            Unmatch
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
