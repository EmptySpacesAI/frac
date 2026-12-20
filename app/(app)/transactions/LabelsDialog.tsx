"use client";

import { useId, useState, useTransition } from "react";
import Link from "next/link";
import { CircleAlert, Tag } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { runAction } from "@/lib/runAction";
import { LABEL_WORDS, type LabelKind, type LabelOption } from "@/lib/labelKinds";
import { labelTransactions } from "./actions";

export type TxnLabels = { classId: string | null; locationId: string | null; tagIds: string[] };

// What a select holds for "no class" and, over several rows, "whatever each has".
const NONE = "none";
const KEEP = "keep";

/**
 * The class, location and tags of one transaction (`current`), or of the
 * ticked ones, where every field starts at "leave as it is".
 */
export default function LabelsDialog({
  ids,
  labels,
  current,
  locked = false,
  subject,
  onDone,
  trigger,
}: {
  ids: () => string[];
  labels: LabelOption[];
  /** One row's labels; left out over several. */
  current?: TxnLabels;
  /** Closed period: the class and the location stay (lib/labels.ts → setLabels). */
  locked?: boolean;
  /** "ACME, Oct 3, -$49.00", or "3 transactions". */
  subject: string;
  onDone?: () => void;
  trigger: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const start = (): { one: Record<"CLASS" | "LOCATION", string>; tags: Record<string, "keep" | "add" | "remove"> } => ({
    one: current ? { CLASS: current.classId ?? NONE, LOCATION: current.locationId ?? NONE } : { CLASS: KEEP, LOCATION: KEEP },
    tags: {},
  });
  const [draft, setDraft] = useState(start);
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  const id = useId();

  // A row keeps showing an archived label it has; nothing else offers one.
  const has = (l: LabelOption) => current !== undefined && (current.classId === l.id || current.locationId === l.id || current.tagIds.includes(l.id));
  const options = (kind: LabelKind) => labels.filter((l) => l.kind === kind && (!l.isArchived || has(l)));

  function save() {
    if (pending) return;
    const value = (kind: "CLASS" | "LOCATION", was: string | null | undefined) => {
      const v = draft.one[kind];
      if (v === KEEP || (current && v === (was ?? NONE))) return undefined;
      return v === NONE ? null : v;
    };
    const change = {
      classId: value("CLASS", current?.classId),
      locationId: value("LOCATION", current?.locationId),
      addTagIds: Object.entries(draft.tags).filter(([, v]) => v === "add").map(([k]) => k),
      removeTagIds: Object.entries(draft.tags).filter(([, v]) => v === "remove").map(([k]) => k),
    };
    if (change.classId === undefined && change.locationId === undefined && !change.addTagIds.length && !change.removeTagIds.length) {
      if (current) setOpen(false);
      else setError("Pick something to change.");
      return;
    }
    setError(null);
    run(async () => {
      const r = await runAction(() => labelTransactions({ transactionIds: ids(), ...change }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      const kept = r.lockedRows > 0 ? ` ${r.lockedRows} in the closed period kept ${r.lockedRows === 1 ? "its" : "their"} class and location.` : "";
      toast.success(current ? "Saved" : r.changed === 0 ? "They had that already." : `Changed ${r.changed} ${r.changed === 1 ? "transaction" : "transactions"}.${kept}`);
      onDone?.();
    });
  }

  const pick = (kind: "CLASS" | "LOCATION") => {
    const opts = options(kind);
    if (opts.length === 0) return null;
    const word = LABEL_WORDS[kind].one;
    return (
      <Field>
        <FieldLabel htmlFor={`${id}-${kind}`}>{word === "class" ? "Class" : "Location"}</FieldLabel>
        <Select value={draft.one[kind]} onValueChange={(v) => setDraft((d) => ({ ...d, one: { ...d.one, [kind]: v } }))} disabled={locked}>
          <SelectTrigger id={`${id}-${kind}`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {!current && <SelectItem value={KEEP}>Leave as it is</SelectItem>}
            <SelectItem value={NONE}>No {word}</SelectItem>
            {opts.map((l) => (
              <SelectItem key={l.id} value={l.id}>
                {l.name}
                {l.isArchived ? " (archived)" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    );
  };
  const tags = options("TAG");

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && pending) return;
        if (o) {
          setDraft(start());
          setError(null);
        }
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid min-w-0 grid-cols-1 gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            // A portal's submit reaches the form it was opened from, in React's tree.
            e.stopPropagation();
            save();
          }}
        >
          <DialogHeader>
            <DialogTitle>Class, location and tags</DialogTitle>
            <DialogDescription className="truncate" title={subject}>
              {subject}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="gap-4">
            {pick("CLASS")}
            {pick("LOCATION")}
            {locked && (
              <FieldDescription>The books are closed through this date, so the class and the location stay. Tags can change.</FieldDescription>
            )}
            {tags.length > 0 && (
              <fieldset className="grid gap-1">
                <legend className="mb-2 text-sm font-medium">Tags</legend>
                <div className="max-h-56 overflow-y-auto">
                  {tags.map((l) => {
                    const on = current?.tagIds.includes(l.id) ?? false;
                    const state = draft.tags[l.id] ?? "keep";
                    const set = (v: "keep" | "add" | "remove") => setDraft((d) => ({ ...d, tags: { ...d.tags, [l.id]: v } }));
                    return current ? (
                      <label key={l.id} className="flex items-center gap-2 py-1 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 accent-foreground"
                          checked={state === "keep" ? on : state === "add"}
                          onChange={(e) => set(e.target.checked === on ? "keep" : e.target.checked ? "add" : "remove")}
                        />
                        <span className="min-w-0 truncate">{l.name}</span>
                      </label>
                    ) : (
                      <div key={l.id} className="flex items-center justify-between gap-2 py-1 text-sm">
                        <span className="min-w-0 truncate" title={l.name}>
                          {l.name}
                        </span>
                        <ToggleGroup
                          type="single"
                          size="sm"
                          variant="outline"
                          spacing={0}
                          aria-label={`Tag ${l.name}`}
                          value={state}
                          onValueChange={(v) => v && set(v as "keep" | "add" | "remove")}
                        >
                          <ToggleGroupItem value="keep">Leave</ToggleGroupItem>
                          <ToggleGroupItem value="add">Add</ToggleGroupItem>
                          <ToggleGroupItem value="remove">Remove</ToggleGroupItem>
                        </ToggleGroup>
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            )}
          </FieldGroup>
          {error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter className="items-center sm:justify-between">
            <Link href="/classes" className="text-sm text-muted-foreground underline underline-offset-3 hover:text-foreground">
              Edit the lists
            </Link>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">
                {pending && <Spinner />}
                Save
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The tag icon at the end of a row. */
export function LabelsButton({ txnId, labels, current, locked, subject }: { txnId: string; labels: LabelOption[]; current: TxnLabels; locked: boolean; subject: string }) {
  return (
    <LabelsDialog
      ids={() => [txnId]}
      labels={labels}
      current={current}
      locked={locked}
      subject={subject}
      trigger={
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" aria-label={`Class, location and tags for ${subject}`}>
          <Tag />
        </Button>
      }
    />
  );
}
