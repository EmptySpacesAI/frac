"use client";

import { useTransition } from "react";
import { ArchiveRestore } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";
import { restoreAccount } from "./actions";

/** Puts an archived account back on the chart (S56). The action revalidates. */
export default function RestoreAccountButton({ id, name }: { id: string; name: string }) {
  const [pending, start] = useTransition();
  // Restored, its row leaves the archived list, and the button with it (R-M60).
  const ref = useFocusFallback(() => document.getElementById("archived-accounts"));
  return (
    <Button
      ref={ref}
      variant="ghost"
      size="sm"
      aria-disabled={pending}
      // Each row's says which account (R-L76).
      aria-label={`Restore ${name}`}
      onClick={() => {
        if (pending) return;
        start(async () => {
          const r = await runAction(() => restoreAccount(id));
          if (r.ok) toast.success(`${name} is back on the chart.`);
        });
      }}
    >
      {pending ? <Spinner /> : <ArchiveRestore />}
      Restore
    </Button>
  );
}
