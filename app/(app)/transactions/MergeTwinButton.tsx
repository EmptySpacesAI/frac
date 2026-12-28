"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Merge } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";
import { mergeDuplicate } from "./actions";

/**
 * Keeps the bank's copy of a payment someone also added by hand: the hand-added
 * row's category and files go onto it, and the hand-added row goes (S95).
 * Confirmed first: the pairing is a guess (same bank, amount and direction
 * within days), two real payments of one amount can be paired, and the
 * hand-added row is deleted for good (R-M40).
 */
export default function MergeTwinButton({
  transactionId,
  label,
  subject = label,
}: {
  transactionId: string;
  label: string;
  /** What the row is, for the button's accessible name. */
  subject?: string;
}) {
  const [pending, start] = useTransition();
  // Merged, this row is deleted and the button with it (R-M60).
  const keep = useFocusFallback();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          ref={keep}
          variant="outline"
          size="sm"
          aria-disabled={pending}
          onClick={(e) => pending && e.preventDefault()}
          // Starts with the words on the button, so asking for it by what it
          // says finds it.
          aria-label={`Merge with the bank’s copy: ${subject}`}
        >
          {pending ? <Spinner /> : <Merge />}
          Merge with the bank&rsquo;s
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge into the bank&rsquo;s copy?</AlertDialogTitle>
          <AlertDialogDescription>
            &ldquo;{label}&rdquo; was added by hand, and the bank feed has a payment of the same amount a few days
            either side. Its category and files move onto the bank&rsquo;s row, and this one is deleted. If they
            are two different payments, keep both.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep both</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() =>
              start(async () => {
                const r = await runAction(() => mergeDuplicate(transactionId));
                if (r.ok) toast.success("Merged — the bank's copy keeps your category and files.");
              })
            }
          >
            Merge
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
