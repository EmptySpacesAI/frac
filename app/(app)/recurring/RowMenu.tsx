"use client";

import { useRef, useState, useTransition } from "react";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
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
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { runAction } from "@/lib/runAction";
import { removeRecurring } from "./actions";
import RecurringDialog, { type RecurringDraft } from "./RecurringDialog";

type Form = Pick<React.ComponentProps<typeof RecurringDialog>, "workspaceId" | "accounts" | "funds" | "today" | "closedThrough">;

/** Edit and Remove: what can be done to a recurring entry, behind one button on its row. */
export default function RowMenu({ form, draft, label }: { form: Form; draft: RecurringDraft & { id: string }; /** Its name and amount, for the button's accessible name. */ label: string }) {
  const [editing, setEditing] = useState(false);
  // The form is made the first time it is asked for, not once a row: closed,
  // it would still work out each row's dates on every render of the page.
  const [asked, setAsked] = useState(false);
  const [asking, setAsking] = useState(false);
  const [pending, start] = useTransition();
  const menu = useRef<HTMLButtonElement | null>(null);
  const focus = useFocusReturn();
  // Removed, the row goes and this menu with it.
  const keep = useFocusFallback();
  const { name } = draft;

  function remove() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => removeRecurring(draft.id));
      if (r.ok) toast.success(`Removed ${name}.`);
    });
  }

  return (
    <>
      {/* modal={false}: the menu hands off to a dialog. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={(node) => {
              menu.current = node;
              return keep(node);
            }}
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={`Actions for ${label}`}
          >
            {pending ? <Spinner /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuItem
            onSelect={() => {
              focus.remember(menu.current);
              setAsked(true);
              setEditing(true);
            }}
          >
            <Pencil />
            Edit…
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => {
              focus.remember(menu.current);
              setAsking(true);
            }}
          >
            <Trash2 />
            Remove…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {asked && <RecurringDialog {...form} draft={draft} open={editing} onOpenChange={setEditing} onCloseAutoFocus={focus.restore} />}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
            <AlertDialogDescription>
              It won&rsquo;t be booked again, and any still waiting go with it. What it has booked stays in the books.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Remove it
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
