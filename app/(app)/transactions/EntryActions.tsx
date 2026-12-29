"use client";

import Link from "next/link";
import { useCallback, useRef, useState, useTransition } from "react";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { MoreHorizontal, Pencil, Repeat, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { notesGo } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { editEntryMemo, reverseEntry, deleteJournalEntry } from "./journalActions";

type Pane = "memo" | "reverse" | "delete" | null;

export default function EntryActions({
  entryId,
  memo,
  alreadyReversed,
  isReversal,
  isTransfer = false,
  notes = 0,
  canRecur = false,
  locked = false,
  label,
}: {
  entryId: string;
  memo: string | null;
  alreadyReversed: boolean;
  isReversal: boolean;
  /** A matched transfer's entry: deleting it is refused until it is unmatched. */
  isTransfer?: boolean;
  /** How many notes its transaction has, which a delete takes with it. */
  notes?: number;
  /** Written by hand, so it can be booked again and again (lib/recurring.ts → canRecur). */
  canRecur?: boolean;
  /**
   * Dated in a closed period (lib/lock.ts). Its memo and the entry itself stay
   * as filed, but Reverse is still offered: the mirror is dated today, and
   * that is how something in a closed period is cancelled (docs/bookkeeping.md).
   */
  locked?: boolean;
  /** What the entry is, for the menu button's accessible name. */
  label?: string;
}) {
  const [pane, setPane] = useState<Pane>(null);
  // The dialogs open from the menu, not from a Trigger of their own, so on
  // close focus would land on <body> and the next Tab start at the top of the
  // page (sweep S18): it goes back to the "…" button instead.
  const menuButton = useRef<HTMLButtonElement>(null);
  const focus = useFocusReturn();
  const openPane = (p: Exclude<Pane, null>) => {
    focus.remember(menuButton.current);
    setPane(p);
  };
  // Deleted, the row leaves the list with this menu and its dialog: focus
  // goes on to the page, not back to the top of it (R-M60).
  const keep = useFocusFallback();
  const menuRef = useCallback(
    (n: HTMLButtonElement | null) => {
      menuButton.current = n;
      return keep(n);
    },
    [keep]
  );
  const [draft, setDraft] = useState(memo ?? "");
  // Set once Save was pressed on an empty memo: the field then says so.
  const [memoMissing, setMemoMissing] = useState(false);
  const memoInput = useRef<HTMLInputElement>(null);
  const [pending, start] = useTransition();

  // Never let a dialog close underneath a running server action.
  function onOpenChange(open: boolean) {
    if (!open && !pending) setPane(null);
  }

  function saveMemo() {
    if (pending) return;
    // Not a disabled Save that never says why: the gap is named beside the
    // field, and the field takes focus.
    if (!draft.trim()) {
      setMemoMissing(true);
      memoInput.current?.focus();
      return;
    }
    start(async () => {
      const r = await runAction(() => editEntryMemo({ entryId, memo: draft }));
      if (!r.ok) return;
      setPane(null);
      toast.success("Memo saved");
    });
  }

  function doReverse() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => reverseEntry({ entryId }));
      if (!r.ok) return;
      setPane(null);
      toast.success("Reversed — a mirroring entry dated today");
    });
  }

  function doDelete() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => deleteJournalEntry({ entryId }));
      if (!r.ok) return;
      setPane(null);
      toast.success("Entry deleted");
    });
  }

  const canReverse = !alreadyReversed && !isReversal;
  const canDelete = !alreadyReversed && !isTransfer && !locked;

  return (
    <>
      {/* modal={false}: the menu hands off to a dialog, and a modal menu can
          leave the page unclickable once that dialog closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button ref={menuRef} variant="ghost" size="icon-sm" aria-label={label ? `Actions for ${label}` : "Entry actions"}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem
            disabled={locked}
            onSelect={() => {
              setDraft(memo ?? "");
              setMemoMissing(false);
              openPane("memo");
            }}
          >
            <Pencil />
            {locked ? "Reopen the books to edit the memo" : "Edit memo"}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!canReverse || pending}
            onSelect={() => openPane("reverse")}
          >
            <Undo2 />
            {alreadyReversed ? "Already reversed" : isReversal ? "Is a reversal" : "Reverse entry"}
          </DropdownMenuItem>
          {canRecur && (
            <DropdownMenuItem asChild>
              <Link href={`/recurring?from=${entryId}`}>
                <Repeat />
                Make it recurring
              </Link>
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={pending || !canDelete}
            onSelect={() => openPane("delete")}
          >
            <Trash2 />
            {alreadyReversed
              ? "Delete the reversal first"
              : isTransfer
                ? "Unmatch before deleting"
                : locked
                  ? "Reopen the books to delete"
                  : "Delete entry"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={pane === "memo"} onOpenChange={onOpenChange}>
        <DialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              saveMemo();
            }}
          >
            <DialogHeader>
              <DialogTitle>Edit memo</DialogTitle>
              <DialogDescription>The memo shown on this journal entry.</DialogDescription>
            </DialogHeader>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={`memo-${entryId}`}>Memo</FieldLabel>
                <Input
                  id={`memo-${entryId}`}
                  ref={memoInput}
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  required
                  aria-required
                  aria-invalid={(memoMissing && !draft.trim()) || undefined}
                  aria-describedby={memoMissing && !draft.trim() ? `memo-${entryId}-error` : undefined}
                  // The server's limit, here rather than as a refusal (R-L70).
                  maxLength={200}
                  // Read-only, not disabled, while it saves: Enter submits
                  // from here, and a disabled field drops focus (R-M60).
                  readOnly={pending}
                />
                {memoMissing && !draft.trim() && <FieldError id={`memo-${entryId}-error`}>Enter a memo.</FieldError>}
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button type="button" variant="outline" aria-disabled={pending} onClick={() => !pending && setPane(null)}>
                Cancel
              </Button>
              {/* Never disabled: pressed on an empty memo it says what's missing. */}
              <Button type="submit" aria-disabled={pending}>
                {pending && <Spinner />}
                {pending ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={pane === "reverse"} onOpenChange={onOpenChange}>
        <AlertDialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Reverse this entry?</AlertDialogTitle>
            {/* What it really does (R-M36): every line is mirrored, the bank's
                too — not a way to move a category. */}
            <AlertDialogDescription>
              A new entry dated today mirrors every line of this one — the bank&rsquo;s side too, so
              the payment stops counting on that account from today. If it&rsquo;s only in the wrong
              category, change the category instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              aria-disabled={pending}
              onClick={(e) => {
                e.preventDefault();
                doReverse();
              }}
            >
              {pending && <Spinner />}
              Reverse entry
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={pane === "delete"} onOpenChange={onOpenChange}>
        <AlertDialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this journal entry?</AlertDialogTitle>
            {/* Not "prefer Reverse": that cancels the bank's side too. A
                category is fixed in place, or by Reclassify… once closed (R-M36). */}
            <AlertDialogDescription>
              The entry leaves the books. A bank-feed transaction stays out on every future sync
              and rebuild; a hand-added one is removed. Use this for a duplicate or a wrong feed
              entry. If it&rsquo;s only in the wrong category, change the category instead — or use
              Reclassify… once its period is closed.
              {notesGo(notes)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              aria-disabled={pending}
              onClick={(e) => {
                e.preventDefault();
                doDelete();
              }}
            >
              {pending && <Spinner />}
              Delete entry
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
