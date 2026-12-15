"use client";

import { useTransition } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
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
import { forgetRule } from "./actions";

// Destructive, so it confirms like every other destructive action (L20).
// The action revalidates the page; no router.refresh() (M37).
export default function ForgetRuleButton({
  id,
  label,
  direction,
}: {
  id: string;
  label: string;
  /** A counterparty can have a rule each way; the name says which (R-L76). */
  direction: "in" | "out";
}) {
  const [pending, start] = useTransition();
  // Forgotten, the row goes and this with it (R-M60).
  const ref = useFocusFallback();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        {/* Not disabled while it runs: the dialog hands focus back here as it
            closes, and a disabled button can't take it (R-M60). */}
        <Button
          ref={ref}
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          aria-label={`Forget rule for ${label}, money ${direction}`}
          aria-disabled={pending}
          onClick={(e) => pending && e.preventDefault()}
        >
          {pending ? <Spinner /> : <Trash2 />}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Forget the rule for {label}?</AlertDialogTitle>
          <AlertDialogDescription>
            Lines it already moved stay where they are. The next transaction from {label} falls
            through to the vendor table, or to Uncategorized — and teaches a fresh rule when someone
            picks its category.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() =>
              start(async () => {
                const r = await runAction(() => forgetRule({ id }));
                // Said, as the row going says nothing (R-M61).
                if (r.ok) toast.success(`Forgot the rule for ${label}.`);
              })
            }
          >
            Forget rule
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
