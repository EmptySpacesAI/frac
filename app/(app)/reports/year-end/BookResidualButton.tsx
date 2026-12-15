"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { bookFxResidual } from "./actions";

/**
 * One click for a Wise residual the close checklist found (lib/close.ts). The
 * action revalidates, and the residual booked, its checklist row goes with
 * this button. `about`: the row's label, for a list of buttons read on their
 * own (R-L76).
 */
export default function BookResidualButton({
  accountId,
  through,
  label,
  about,
}: {
  accountId: string;
  through: string;
  label: string;
  about: string;
}) {
  const [pending, start] = useTransition();
  // Its row goes once the residual is booked: focus goes on to the page (R-M60).
  const keep = useFocusFallback();
  return (
    <Button
      ref={keep}
      variant="outline"
      size="sm"
      // aria-disabled, not disabled: a disabled button drops the focus it has (R-M60).
      aria-disabled={pending}
      onClick={() => {
        if (pending) return;
        start(async () => {
          const r = await runAction(() => bookFxResidual({ accountId, through }));
          if (r.ok) toast.success(r.message);
        });
      }}
    >
      {pending && <Spinner />}
      {label}
      <span className="sr-only">: {about}</span>
    </Button>
  );
}
