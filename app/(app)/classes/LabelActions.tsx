"use client";

import { useId, useRef, useState, useTransition } from "react";
import { Archive, ArchiveRestore, MoreHorizontal, Pencil } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { runAction } from "@/lib/runAction";
import { LABEL_WORDS, type LabelKind } from "@/lib/labelKinds";
import { saveLabelName, setLabelArchived } from "./actions";

/**
 * Rename and Archive. Archiving takes nothing off a transaction and is undone
 * from the same menu, so it doesn't ask first.
 */
export default function LabelActions({ id, kind, name, isArchived }: { id: string; kind: LabelKind; name: string; isArchived: boolean }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const menu = useRef<HTMLButtonElement>(null);
  const focus = useFocusReturn();
  const fieldId = useId();

  function save() {
    if (pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => saveLabelName({ id, name: draft }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success("Renamed");
    });
  }

  function archive() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => setLabelArchived({ id, archived: !isArchived }));
      if (r.ok) toast.success(isArchived ? `Restored ${name}` : `Archived ${name}. Transactions that have it keep it.`);
    });
  }

  return (
    <>
      {/* modal={false}: the menu hands off to a dialog (EntryActions.tsx). */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button ref={menu} variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Actions for ${LABEL_WORDS[kind].one} ${name}`}>
            {pending && !open ? <Spinner /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuItem
            onSelect={() => {
              focus.remember(menu.current);
              setDraft(name);
              setError(null);
              setOpen(true);
            }}
          >
            <Pencil />
            Rename…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={archive}>
            {isArchived ? <ArchiveRestore /> : <Archive />}
            {isArchived ? "Restore" : "Archive"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent className="sm:max-w-sm" onCloseAutoFocus={focus.restore}>
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <DialogHeader>
              <DialogTitle>Rename {name}</DialogTitle>
              <DialogDescription>The new name shows on every transaction and report that has it.</DialogDescription>
            </DialogHeader>
            <Field>
              <FieldLabel htmlFor={fieldId}>Name</FieldLabel>
              <Input
                id={fieldId}
                value={draft}
                maxLength={60}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${fieldId}-error` : undefined}
              />
              {error && <FieldError id={`${fieldId}-error`}>{error}</FieldError>}
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">
                {pending && <Spinner />}
                {pending ? "Renaming…" : "Rename"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
