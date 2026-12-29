"use client";

import { useTransition } from "react";
import { cn } from "@/lib/utils";
import { runAction } from "@/lib/runAction";
import { switchWorkspace } from "../workspaceActions";

/**
 * Opens a company at a page of it, as the sidebar's switcher does: the action
 * sets the cookie, only for a company they belong to, and redirects. A button,
 * not a link, because it changes which books every open tab writes to.
 */
export default function OpenCompany({
  id,
  next,
  label,
  className,
  children,
}: {
  id: string;
  next: string;
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  const [pending, start] = useTransition();
  function open() {
    if (pending) return;
    const form = new FormData();
    form.set("workspaceId", id);
    form.set("next", next);
    start(async () => {
      await runAction(() => switchWorkspace(form));
    });
  }
  return (
    <button
      type="button"
      onClick={open}
      aria-label={label}
      aria-disabled={pending}
      className={cn(
        // Taller on a phone, where a finger has to hit it.
        "inline-flex min-h-9 items-center gap-1.5 text-left underline-offset-4 hover:underline md:min-h-0",
        pending && "opacity-60",
        className
      )}
    >
      <span className="contents">{children}</span>
    </button>
  );
}
