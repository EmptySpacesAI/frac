"use client";

import { useId, useState, useTransition } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import DatePicker from "@/components/DatePicker";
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
import { Field, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";
import { removeImported } from "./actions";

/** Takes an import back, all of it or some days of it, so a file whose figures changed can be brought in again. */
export default function RemoveImportButton({ workspaceId, tool, name, from, to }: { workspaceId: string; tool: string; name: string; from: string; to: string }) {
  const [pending, start] = useTransition();
  const [first, setFirst] = useState(from);
  const [last, setLast] = useState(to);
  const id = useId();
  const ref = useFocusFallback();
  return (
    <AlertDialog
      onOpenChange={(o) => {
        if (!o) return;
        setFirst(from);
        setLast(to);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          ref={ref}
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          aria-label={`Remove what was imported from ${name}`}
          aria-disabled={pending}
          onClick={(e) => pending && e.preventDefault()}
        >
          {pending ? <Spinner /> : <Trash2 />}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove what was imported from {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            The entries imported between these days are deleted, and you can import the file again. Bank transactions stay where they are: ones
            moved to the clearing account aren&rsquo;t income or an expense until you do. If nothing from {name} is left, its next ones are filed as they were before you imported.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`${id}-from`}>First day</FieldLabel>
            <DatePicker id={`${id}-from`} value={first} onChange={setFirst} aria-label="First day" />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-to`}>Last day</FieldLabel>
            <DatePicker id={`${id}-to`} value={last} onChange={setLast} aria-label="Last day" />
          </Field>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep them</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() =>
              start(async () => {
                const r = await runAction(() => removeImported({ ws: workspaceId, tool, from: first, to: last }));
                if (!r.ok) return;
                if ("background" in r) return void toast.message(`Still removing what was imported from ${name}. Activity says when it is done.`, { duration: Infinity });
                toast.success(
                  `Removed ${r.removed.toLocaleString("en-US")} ${r.removed === 1 ? "entry" : "entries"} imported from ${name}.` +
                    (r.reversed ? ` ${r.reversed} that had been reversed ${r.reversed === 1 ? "was" : "were"} left.` : ""),
                  r.kept.length
                    ? { description: `Rules still file these to what payroll owes: ${r.kept.slice(0, 5).join(", ")}${r.kept.length > 5 ? "…" : ""}. If they came from this import, forget them under Rules.` }
                    : undefined
                );
              })
            }
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
