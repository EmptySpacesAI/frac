"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { runAction, toastError } from "@/lib/runAction";
import { syncAll } from "@/app/(app)/integrations/actions";
import { BANK_LABEL } from "@/components/BankLogo";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

// Every connected bank, pulled now, from the Overview. The per-bank detail
// (what came in, what failed and why) is on Integrations, which this points
// to when something went wrong. The action revalidates, so the figures on the
// page behind the toast are already the new ones (M37).
export default function SyncNow({ workspaceId }: { workspaceId: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();

  function sync() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => syncAll(workspaceId));
      if (!r.ok) return;
      if (r.background) {
        // A big pull outlasted the request; it carries on, and the page
        // watches its lease until it lands (components/SyncWatcher.tsx).
        toast.message("Still syncing — the figures update when it's done.");
        router.refresh();
        return;
      }
      const { ran, failed } = r.result;
      const errors =
        failed.length +
        ran.reduce(
          (n, { result: x }) =>
            n +
            (x.brex?.errors.length ?? 0) +
            (x.ramp?.errors.length ?? 0) +
            (x.mercury?.errors.length ?? 0) +
            (x.meow?.errors.length ?? 0) +
            (x.wise?.errors.length ?? 0) +
            (x.simplefin?.errors.length ?? 0),
          0
        ) +
        (r.result.finishError ? 1 : 0);
      const names = ran.map((x) => BANK_LABEL[x.target]);
      if (errors) {
        // Each bank's row on Integrations keeps its last problem now (S46).
        toastError(
          `Synced with ${errors} ${errors === 1 ? "problem" : "problems"} — each bank's row on Integrations says what.`
        );
      } else {
        toast.success(`Synced ${names.join(", ")}.`);
      }
    });
  }

  return (
    // Not disabled while it runs: focus would drop to the top of the page (R-M60).
    <Button variant="outline" size="sm" onClick={sync} aria-disabled={pending}>
      {pending ? <Spinner /> : <RefreshCw />}
      {pending ? "Syncing…" : "Sync now"}
    </Button>
  );
}
