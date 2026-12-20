"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";

/** A button that asks first, then runs a server action: the question stays open, with the refusal in it, when the action says no. */
export default function ConfirmButton<T extends { ok: true } | { ok: false; error: string }>({
  children,
  title,
  description,
  confirm,
  run,
  done,
  onDone,
  variant = "outline",
  size = "default",
  destructive = true,
  "aria-label": ariaLabel,
}: {
  children: React.ReactNode;
  title: string;
  description: React.ReactNode;
  /** The button that does it: "Void invoice". */
  confirm: string;
  run: () => Promise<T>;
  /** The toast once it's done. */
  done: string;
  onDone?: () => void;
  variant?: React.ComponentProps<typeof Button>["variant"];
  size?: React.ComponentProps<typeof Button>["size"];
  destructive?: boolean;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Done, the row it is on may go and this with it.
  const ref = useFocusFallback();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        setOpen(o);
        setError(null);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button ref={ref} type="button" variant={variant} size={size} aria-label={ariaLabel}>
          {children}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel aria-disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? "destructive" : "default"}
            aria-disabled={pending}
            onClick={(e) => {
              // Stays open until the server answers.
              e.preventDefault();
              if (pending) return;
              setError(null);
              start(async () => {
                const r = await runAction<T>(run, { quiet: true });
                if (!r.ok) return setError(r.error);
                setOpen(false);
                toast.success(done);
                onDone?.();
              });
            }}
          >
            {pending && <Spinner />}
            {confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
