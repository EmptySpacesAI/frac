"use client";

import { useId, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CircleAlert, FolderInput } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { formatUSD } from "@/lib/money";
import { formatInputDate } from "@/lib/period";
import { ACTION_FAILED, runAction } from "@/lib/runAction";
import type { QboImportSummary } from "@/lib/quickbooksImport";

/** `partial`: the import stopped partway, and what had landed is in the books. */
type Refusal = { error: string; problems?: string[]; partial?: { entries: number; accounts: number } };
type Answer = QboImportSummary | { ok: true; background: true } | ({ ok: false } & Refusal);

const MAX_BYTES = 20 * 1024 * 1024;
const ACCEPT = ".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Moving in from QuickBooks Online (lib/quickbooksImport.ts): the Journal and
 * the Account List as QuickBooks exports them. Checked first and shown — what
 * would be added, and the total to hold against QuickBooks' own — then
 * imported on a second press. Owners only; the server says so too.
 */
export default function ImportQuickbooksButton({ workspaceId }: { workspaceId: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  const [preview, setPreview] = useState<QboImportSummary | null>(null);
  const [pending, start] = useTransition();
  const journal = useRef<HTMLInputElement>(null);
  const accounts = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const id = useId();

  function send(write: boolean) {
    if (pending) return;
    const j = journal.current?.files?.[0];
    const a = accounts.current?.files?.[0];
    if (!j) return setError({ error: "Pick the Journal report." });
    if (j.size > MAX_BYTES || (a?.size ?? 0) > MAX_BYTES) return setError({ error: "That file is over 20 MB. Export the Journal a year at a time and import each." });
    setError(null);
    start(async () => {
      const body = new FormData();
      body.set("ws", workspaceId);
      body.set("journal", j);
      if (a) body.set("accounts", a);
      if (write) body.set("write", "1");
      let refused: Refusal | null = null;
      const r = await runAction(
        async () => {
          const res = await fetch("/api/quickbooks", { method: "POST", body });
          const json = (await res.json().catch(() => null)) as Answer | null;
          if (json && json.ok === false) refused = json;
          return json && typeof json.ok === "boolean" ? json : { ok: false as const, error: ACTION_FAILED };
        },
        { quiet: true }
      );
      if (!r.ok) {
        // Set inside the callback, which the compiler doesn't follow.
        const said = refused as Refusal | null;
        // Stopped partway: the page behind shows what did land.
        if (said?.partial) router.refresh();
        return setError(said ?? { error: r.error });
      }
      if ("background" in r) {
        setOpen(false);
        toast.message(write ? "Still importing from QuickBooks. The entries appear in the Journal as they land." : "That file is taking a while to check. Try again in a minute.");
        return router.refresh();
      }
      if (!r.imported) return setPreview(r);
      setOpen(false);
      toast.success(
        r.entries === 0 && r.newAccounts.length === 0
          ? "Everything in that Journal was already imported."
          : `Imported ${plural(r.entries, "entry", "entries")} from QuickBooks${r.newAccounts.length ? ` and added ${plural(r.newAccounts.length, "account")}` : ""}.`
      );
      router.refresh();
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (o) {
          setError(null);
          setPreview(null);
        }
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <FolderInput />
          Import from QuickBooks
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Move in from QuickBooks Online</DialogTitle>
          <DialogDescription>
            Brings over your accounts and every transaction, with the same debits and credits QuickBooks has. In
            QuickBooks open Reports and export two of them to Excel or CSV: <strong>Journal</strong>, with the period set to All
            Dates, and <strong>Account List</strong>.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor={`${id}-journal`}>Journal</FieldLabel>
            <Input
              id={`${id}-journal`}
              ref={journal}
              type="file"
              accept={ACCEPT}
              disabled={pending}
              onChange={() => setPreview(null)}
              aria-invalid={!!error || undefined}
              aria-describedby={error ? `${id}-error` : undefined}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-accounts`}>Account List</FieldLabel>
            <Input id={`${id}-accounts`} ref={accounts} type="file" accept={ACCEPT} disabled={pending} onChange={() => setPreview(null)} aria-describedby={`${id}-accounts-hint`} />
            <FieldDescription id={`${id}-accounts-hint`}>
              Says what kind each account is. An account already on your chart under the same name is used as it is.
            </FieldDescription>
          </Field>
        </FieldGroup>
        {error && (
          <Alert variant="destructive" id={`${id}-error`}>
            <CircleAlert />
            <AlertDescription>
              {error.error}
              {error.problems && error.problems.length > 0 && (
                <ul className="mt-2 list-disc pl-4">
                  {error.problems.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        )}
        {preview && (
          <div className="rounded-md border p-3 text-sm" role="status">
            <div className="font-medium">
              {preview.entries === 0
                ? "Nothing new: every entry in this Journal is already here."
                : `${plural(preview.entries, "entry", "entries")}, ${formatInputDate(preview.from) ?? preview.from} to ${formatInputDate(preview.to) ?? preview.to}`}
            </div>
            <ul className="mt-1 space-y-0.5 text-muted-foreground">
              <li>
                The Journal totals <span className="font-mono">{formatUSD(preview.totalCents)}</span> in debits. QuickBooks shows the same figure on
                the report&rsquo;s last line.
              </li>
              {preview.alreadyThere > 0 && <li>{plural(preview.alreadyThere, "entry", "entries")} already imported will be skipped.</li>}
              <li>
                {preview.newAccounts.length === 0
                  ? "Every account is already on your chart."
                  : `${plural(preview.newAccounts.length, "account")} will be added; ${preview.matchedAccounts} already on your chart.`}
              </li>
              {preview.unknownTypes.length > 0 && <li>Not read from the Account List (unknown type): {preview.unknownTypes.join(", ")}.</li>}
              <li>
                A bank connected later through SimpleFIN or Mercury carries on from the day after its last imported entry. Brex,
                Meow, Wise and Ramp bring their own whole history: don&rsquo;t connect one whose account is in this Journal.
              </li>
            </ul>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            Cancel
          </Button>
          {/* Not disabled while it runs, so focus stays put if it's refused (R-M60). */}
          {preview && preview.entries + preview.newAccounts.length > 0 ? (
            <Button onClick={() => send(true)} aria-disabled={pending}>
              {pending && <Spinner />}
              Import
            </Button>
          ) : (
            <Button onClick={() => send(false)} aria-disabled={pending}>
              {pending && <Spinner />}
              Check the files
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
