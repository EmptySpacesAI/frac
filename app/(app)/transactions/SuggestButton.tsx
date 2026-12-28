"use client";

import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { toastError } from "@/lib/runAction";
import { announce } from "@/components/Announcer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

const payeesOf = (n: number) => `${n} ${n === 1 ? "payee" : "payees"}`;

type Result = { ok: true; asked: number; suggested: number; left: number } | { ok: false; error: string };

/**
 * Above To review: asks the model about the payees no rule knows
 * (lib/ai/suggest.ts). A press, not something the page does by itself, since
 * each batch is paid for and sends those names to Anthropic.
 */
export default function SuggestButton({ workspaceId, payees }: { workspaceId: string; payees: number }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  // Nobody left to ask about takes the button off the page; the first row's
  // picker has the focus it held, rather than nothing.
  useLayoutEffect(() => {
    const el = button.current;
    return () => {
      if (el && document.activeElement === el) setTimeout(() => document.querySelector<HTMLElement>("[data-category-cell] button")?.focus(), 0);
    };
  }, []);

  async function ask() {
    if (pending) return;
    setPending(true);
    const r = await fetch("/api/suggestions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ws: workspaceId }),
    })
      .then((res) => res.json() as Promise<Result>)
      .catch((): Result => ({ ok: false, error: "Couldn't ask just now. Check your connection, then try again." }));
    setPending(false);
    if (!r.ok) {
      // The only sign it failed, so it stays until dismissed.
      toastError(r.error);
      return;
    }
    const said =
      r.suggested === 0
        ? `No suggestion for ${payeesOf(r.asked)}: the bank's text doesn't say what they were for.`
        : `A category suggested for ${r.suggested} of ${payeesOf(r.asked)}. Nothing is booked until you pick it.`;
    toast.message(r.left > 0 ? `${said} ${payeesOf(r.left)} still to ask about.` : said);
    announce(said);
    router.refresh();
  }

  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm">
      <p className="text-muted-foreground">
        AI can suggest a category for {payeesOf(payees)} nobody has filed yet. You accept each one, or don&rsquo;t.
      </p>
      {/* aria-disabled, not disabled: it keeps the focus while it works. */}
      <Button ref={button} variant="outline" size="sm" onClick={ask} aria-disabled={pending}>
        {pending && <Spinner />}
        {pending ? "Asking…" : "Suggest categories"}
      </Button>
    </div>
  );
}
