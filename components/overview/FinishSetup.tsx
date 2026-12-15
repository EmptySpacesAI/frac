"use client";

import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { ArrowRight, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SetupItem } from "@/lib/setup";

/**
 * What setup left undone, above the dashboard (S90): the checklist used to
 * vanish at the first entry, half-finished. Dismissed per browser and company
 * — a convenience, not a record; the steps themselves still show on their pages.
 */
export default function FinishSetup({ workspaceId, items }: { workspaceId: string; items: SetupItem[] }) {
  const key = `frac.finish-setup.${workspaceId}`;
  const [hidden, setHidden] = useState(true);
  const ids = items.map((i) => i.id).join(",");
  useEffect(() => {
    try {
      // Hidden while every open step is one that was open when dismissed:
      // finishing a step keeps it hidden, a step that wasn't there shows it.
      const seen = new Set((localStorage.getItem(key) ?? "").split(","));
      setHidden(ids !== "" && localStorage.getItem(key) !== null && ids.split(",").every((id) => seen.has(id)));
    } catch {
      setHidden(false);
    }
  }, [key, ids]);
  if (hidden || items.length === 0) return null;

  function dismiss() {
    try {
      // Remembers which steps were open: a new one shows the card again.
      localStorage.setItem(key, ids);
    } catch {
      // Private window: it just comes back next visit.
    }
    // The card goes, with the button that had focus: on to the page rather
    // than back to the top of it (R-M60).
    flushSync(() => setHidden(true));
    document.getElementById("main")?.focus();
  }

  return (
    <section aria-labelledby="finish-setup" className="border bg-muted/30 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="finish-setup" className="text-sm font-medium">
          Finish setting up
        </h2>
        <Button variant="ghost" size="icon-sm" onClick={dismiss} aria-label="Hide until something new">
          <X />
        </Button>
      </div>
      <ul className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((i) => (
          <li key={i.id}>
            <Link href={i.href} className="group flex items-start gap-2 text-sm">
              <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden />
              <span>
                <span className="font-medium group-hover:underline">{i.label}</span>
                <span className="block text-xs text-muted-foreground">{i.detail}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
