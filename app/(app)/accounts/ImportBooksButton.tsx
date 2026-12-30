"use client";

import { fileBytes, fileMb } from "@/lib/fileLimit";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { formatUSD } from "@/lib/money";
import { formatInputDate } from "@/lib/period";
import { ACTION_FAILED, runAction } from "@/lib/runAction";
import { postForm } from "@/lib/uploadClient";
import type { QboImportSummary } from "@/lib/quickbooksImport";

/** `partial`: the import stopped partway, and what had landed is in the books. */
type Refusal = { error: string; problems?: string[]; partial?: { entries: number; accounts: number } };
type Answer = QboImportSummary | { ok: true; background: true } | ({ ok: false } & Refusal);

const MAX_BYTES = fileBytes(20);
const SHEET = ".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Where the books are coming from: what to export there, and which files that makes. */
const SOURCES = {
  qbo: {
    label: "QuickBooks Online",
    name: "QuickBooks",
    how: (
      <>
        In QuickBooks open Reports and export two of them to Excel or CSV: <strong>Journal</strong>, with the period set to All
        Dates, and <strong>Account List</strong>.
      </>
    ),
    first: { label: "Journal", accept: SHEET },
    second: { label: "Account List", accept: SHEET },
    total: "The Journal",
    sameFigure: "QuickBooks shows the same figure on the report\u2019s last line.",
  },
  qbd: {
    label: "QuickBooks Desktop",
    name: "QuickBooks",
    how: (
      <>
        Two files from QuickBooks Desktop. The <strong>Journal</strong> report (Reports, Accountant &amp; Taxes, Journal) with the
        dates set to All, exported to Excel or CSV. And the <strong>chart of accounts</strong>: File, Utilities, Export, Lists to
        IIF Files, with Chart of Accounts ticked.
      </>
    ),
    // .iif too: one another program wrote, with the transactions in it, goes here (lib/quickbooksImport.ts → readQuickbooks).
    first: { label: "Journal", accept: `.iif,${SHEET}` },
    second: { label: "Chart of accounts (.iif)", accept: `.iif,${SHEET}` },
    total: "The Journal",
    sameFigure: "QuickBooks shows the same figure on the report\u2019s last line.",
  },
  xero: {
    label: "Xero",
    name: "Xero",
    how: (
      <>
        Two files from Xero. The <strong>Journal Report</strong> (Accounting, Reports), with dates that cover everything, exported
        to Excel. And the <strong>chart of accounts</strong>: Accounting, Chart of accounts, Export. Xero
        lists a credit card as a bank: change its Type in that file to Credit Card first. The books must be kept in US dollars.
      </>
    ),
    first: { label: "Journal Report", accept: SHEET },
    second: { label: "Chart of accounts", accept: SHEET },
    total: "The Journal Report",
    sameFigure: null,
  },
  wave: {
    label: "Wave",
    name: "Wave",
    how: (
      <>
        In Wave open Settings, then Data Export, and choose <strong>Export all transactions as CSV</strong>. Wave emails you a .zip
        file. Pick it here as it is: it holds your accounts and every transaction. The books must be kept in US dollars.
      </>
    ),
    first: { label: "Wave export (.zip)", accept: ".zip,application/zip,.csv,text/csv,.xlsx" },
    second: null,
    total: "The export",
    sameFigure: null,
  },
  gnucash: {
    label: "GnuCash",
    name: "GnuCash",
    how: (
      <>
        Pick the file GnuCash keeps your books in (it usually ends in <strong>.gnucash</strong>). It holds your accounts and every
        transaction. A book saved as a database needs saving as XML first: File, Save As, data format XML.
      </>
    ),
    first: { label: "GnuCash book", accept: ".gnucash,.xml,.xac,.gz" },
    second: null,
    total: "The book",
    sameFigure: null,
  },
} as const;
type Source = keyof typeof SOURCES;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Moving in from QuickBooks Online, QuickBooks Desktop, Xero, Wave or GnuCash
 * (lib/quickbooksImport.ts), from the files each one exports. Checked first and shown — what
 * would be added, and the total to hold against QuickBooks' own — then
 * imported on a second press. Owners and accountants only (lib/roles.ts →
 * mayImportBooks); the server says so too.
 */
export default function ImportBooksButton({ workspaceId }: { workspaceId: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  const [preview, setPreview] = useState<QboImportSummary | null>(null);
  const [source, setSource] = useState<Source>("qbo");
  const [pending, start] = useTransition();
  const from = SOURCES[source];
  const journal = useRef<HTMLInputElement>(null);
  const accounts = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const id = useId();

  function send(write: boolean) {
    if (pending) return;
    const j = journal.current?.files?.[0];
    const a = accounts.current?.files?.[0];
    if (!j) return setError({ error: `Pick the ${from.first.label}${/report/i.test(from.first.label) || !from.second ? "" : " report"}.` });
    // Together, where the host counts the whole request (lib/fileLimit.ts).
    if (j.size > MAX_BYTES || (a?.size ?? 0) > MAX_BYTES || (fileMb(20) < 20 && j.size + (a?.size ?? 0) > MAX_BYTES)) {
      return setError({ error: !from.second ? `That file is over ${fileMb(20)} MB, more than one import takes.` : `That file is over ${fileMb(20)} MB. Export the Journal a year at a time and import each.` });
    }
    setError(null);
    start(async () => {
      const body = new FormData();
      body.set("ws", workspaceId);
      body.set("source", source);
      body.set(from.second ? "journal" : "book", j);
      if (a && from.second) body.set("accounts", a);
      if (write) body.set("write", "1");
      let refused: Refusal | null = null;
      const r = await runAction(
        async () => {
          const res = await postForm("/api/quickbooks", body);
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
        // It asks for something to be done later, so it stays until dismissed.
        toast.message(
          write ? `Still importing from ${from.name}. The entries appear in the Journal as they land, and Activity says how it ended.` : "That file is taking a while to check. Try again in a minute.",
          { duration: Infinity }
        );
        return router.refresh();
      }
      if (!r.imported) return setPreview(r);
      setOpen(false);
      toast.success(
        r.entries === 0 && r.newAccounts.length === 0
          ? "Everything in that file was already imported."
          : `Imported ${plural(r.entries, "entry", "entries")} from ${from.name}${r.newAccounts.length ? ` and added ${plural(r.newAccounts.length, "account")}` : ""}.`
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
          Import your books
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Move in from other books</DialogTitle>
          <DialogDescription>
            Brings over your accounts and every transaction, with the same debits and credits your old books have. {from.how}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor={`${id}-source`}>Coming from</FieldLabel>
            <Select
              value={source}
              onValueChange={(v) => {
                if (pending) return;
                setSource(v as Source);
                setPreview(null);
                setError(null);
                // The files picked were the other program's.
                if (journal.current) journal.current.value = "";
                if (accounts.current) accounts.current.value = "";
              }}
            >
              <SelectTrigger id={`${id}-source`} className="w-full">
                <SelectValue placeholder={from.label} />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(SOURCES) as Source[]).map((k) => (
                  <SelectItem key={k} value={k}>
                    {SOURCES[k].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-journal`}>{from.first.label}</FieldLabel>
            <Input
              id={`${id}-journal`}
              ref={journal}
              type="file"
              accept={from.first.accept}
              disabled={pending}
              onChange={() => setPreview(null)}
              aria-invalid={!!error || undefined}
              aria-describedby={error ? `${id}-error` : undefined}
            />
          </Field>
          {from.second && (
            <Field>
              <FieldLabel htmlFor={`${id}-accounts`}>{from.second.label}</FieldLabel>
              <Input id={`${id}-accounts`} ref={accounts} type="file" accept={from.second.accept} disabled={pending} onChange={() => setPreview(null)} aria-describedby={`${id}-accounts-hint`} />
              <FieldDescription id={`${id}-accounts-hint`}>
                Says what kind each account is. An account already on your chart under the same name is used as it is.
              </FieldDescription>
            </Field>
          )}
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
                ? "Nothing new: every entry in this file is already here."
                : `${plural(preview.entries, "entry", "entries")}, ${formatInputDate(preview.from) ?? preview.from} to ${formatInputDate(preview.to) ?? preview.to}`}
            </div>
            <ul className="mt-1 space-y-0.5 text-muted-foreground">
              <li>
                {from.total} totals <span className="font-mono">{formatUSD(preview.totalCents)}</span> in debits.
                {from.sameFigure && ` ${from.sameFigure}`}
              </li>
              {preview.alreadyThere > 0 && <li>{plural(preview.alreadyThere, "entry", "entries")} already imported will be skipped.</li>}
              <li>
                {preview.newAccounts.length === 0
                  ? "Every account is already on your chart."
                  : `${plural(preview.newAccounts.length, "account")} will be added; ${preview.matchedAccounts} already on your chart.`}
              </li>
              {preview.unknownTypes.length > 0 && <li>Account types this version doesn&rsquo;t know, and left out: {preview.unknownTypes.join(", ")}.</li>}
              <li>
                A bank connected later through SimpleFIN or Mercury carries on from the day after its last imported entry. Brex,
                Meow, Wise and Ramp bring their own whole history: don&rsquo;t connect one whose account is in this file.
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
              {pending ? "Importing…" : "Import"}
            </Button>
          ) : (
            <Button onClick={() => send(false)} aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Checking…" : from.second ? "Check the files" : "Check the file"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
