"use client";

import { useTransition } from "react";
import { toast } from "sonner";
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
import { announce } from "@/components/Announcer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";

type Answer = { ok: true; message?: string } | { ok: false; error: string };

/**
 * A button that does one thing to the books, and says how it went: the
 * action's own `message`, or `done`. With `confirm` it asks first, as
 * everything that removes or books does (L20).
 */
export default function ConfirmButton({
  action,
  confirm,
  done,
  children,
  onDone,
  ...button
}: {
  action: () => Promise<Answer>;
  confirm?: { title: string; description: React.ReactNode; yes: string; no?: string; destructive?: boolean };
  done: string;
  children: React.ReactNode;
  /** After it went through: leave the page of a row that is gone. */
  onDone?: () => void;
} & Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "className" | "aria-label">) {
  const [pending, start] = useTransition();
  // What it acts on can go, and this with it (R-M60).
  const ref = useFocusFallback();
  const run = () =>
    start(async () => {
      // The spinner is for the eye, and the label is the caller's and stays
      // as it is: said, so a screen reader knows the press was taken.
      announce("Working…");
      const r = await runAction<Answer>(action);
      if (!r.ok) return;
      toast.success(r.message ?? done);
      onDone?.();
    });
  // Not disabled while it runs: focus comes back here as the dialog closes,
  // and a disabled button can't take it (R-M60).
  const face = (
    <Button
      {...button}
      ref={ref}
      aria-disabled={pending}
      onClick={(e) => {
        if (pending) e.preventDefault();
        else if (!confirm) run();
      }}
    >
      {pending && <Spinner />}
      {!(pending && button.size?.startsWith("icon")) && children}
    </Button>
  );
  if (!confirm) return face;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{face}</AlertDialogTrigger>
      {/* Its answer can come before the dialog has closed, and take both away. */}
      <AlertDialogContent ref={ref}>
        <AlertDialogHeader>
          <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
          <AlertDialogDescription>{confirm.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{confirm.no ?? "Cancel"}</AlertDialogCancel>
          <AlertDialogAction variant={confirm.destructive ? "destructive" : "default"} onClick={run}>
            {confirm.yes}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
