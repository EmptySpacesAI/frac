"use client";

import { useId, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CircleAlert, FileUp, TriangleAlert } from "lucide-react";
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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { ACTION_FAILED, runAction, toastError } from "@/lib/runAction";
import { postForm } from "@/lib/uploadClient";

type Imported = {
  ok: true;
  created: number;
  alreadyThere: number;
  movedIn: number;
  leftToFeed: number;
  closed: number;
  skipped: number;
  unreadable: number;
  unreadableRows: string[];
  transfersPaired: number;
  errors: string[];
};

/** Past the time budget the import carries on on the server (app/api/statements). */
type StillImporting = { ok: true; background: true };

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * Imports a statement file onto a bank account Frac has no feed for — SVB,
 * Chase, Mercury before its feed is connected: a CSV, or the bank's OFX, QFX
 * or QBO download (lib/csvImport.ts, sweep S28). Overlapping statements are
 * fine: a row already imported is skipped.
 */
export default function ImportStatementButton({ accountId, accountName }: { accountId: string; accountName: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An import that left rows unread stays on screen with them: which rows, and why, is not a note that fades.
  const [unread, setUnread] = useState<{ summary: string; rows: string[]; more: number } | null>(null);
  const [pending, start] = useTransition();
  const file = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const id = useId();

  function submit() {
    if (pending) return;
    const f = file.current?.files?.[0];
    if (!f) return setError("Pick the statement file.");
    if (f.size > MAX_BYTES) return setError("That file is over 5 MB — import it a year at a time.");
    setError(null);
    setUnread(null);
    start(async () => {
      const body = new FormData();
      body.set("accountId", accountId);
      body.set("file", f);
      const r = await runAction(
        async () => {
          const res = await postForm("/api/statements", body);
          const json = (await res.json().catch(() => null)) as Imported | StillImporting | { ok: false; error: string } | null;
          return json && typeof json.ok === "boolean" ? json : { ok: false as const, error: ACTION_FAILED };
        },
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      if ("background" in r) {
        setOpen(false);
        toast.message(`${accountName}: still importing — the rows appear as they land, and Activity says how it ended.`);
        return router.refresh();
      }
      const parts = [
        `${r.created} imported`,
        r.alreadyThere ? `${r.alreadyThere} already there` : "",
        r.movedIn ? `${r.movedIn} left out, on days the history moved in from your old books already covers` : "",
        r.leftToFeed ? `${r.leftToFeed} left to the SimpleFIN feed` : "",
        r.transfersPaired ? `${r.transfersPaired} matched as transfers` : "",
        r.closed ? `${r.closed} in the closed period left out` : "",
        r.skipped ? `${r.skipped} failed or pending at the bank skipped` : "",
        r.unreadable ? `${r.unreadable} unreadable` : "",
      ].filter(Boolean);
      const summary = `${accountName}: ${parts.join(" · ")}.`;
      if (r.unreadableRows.length > 0) {
        setUnread({ summary, rows: r.unreadableRows, more: r.unreadable - r.unreadableRows.length });
        if (file.current) file.current.value = "";
      } else {
        setOpen(false);
        toast.success(summary);
      }
      // Rows that didn't book are a failure to read, not a note that fades (R-M44).
      if (r.errors.length) toastError(r.errors.slice(0, 3).join(" ") + (r.errors.length > 3 ? ` (and ${r.errors.length - 3} more)` : ""));
      // A fetch to a route, not an action: the fresh page doesn't come back on its own.
      router.refresh();
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        // A refusal from the last try is not this one's.
        if (o) {
          setError(null);
          setUnread(null);
        }
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <FileUp />
          Import statement
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Import a statement</DialogTitle>
          <DialogDescription>
            A file downloaded from {accountName}&rsquo;s bank. Each row is booked and categorised like a bank feed&rsquo;s, and
            matched with the other half of any transfer. Rows already imported are skipped, so statements can overlap.
          </DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor={id}>Statement file</FieldLabel>
          {/* The format it needs, and why a file was refused, read with the field (R-L90). */}
          <Input
            id={id}
            ref={file}
            type="file"
            accept=".csv,.ofx,.qfx,.qbo,text/csv,application/x-ofx,application/vnd.intu.qfx,application/vnd.intu.qbo"
            disabled={pending}
            aria-invalid={!!error || undefined}
            aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
          />
          <FieldDescription id={`${id}-hint`}>
            A QuickBooks (.qbo), Quicken (.qfx) or OFX download works as it is. A CSV needs a header row with a
            date, a description, and an amount — or debit and credit — column.
          </FieldDescription>
        </Field>
        {error && (
          <Alert variant="destructive" id={`${id}-error`}>
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {unread && (
          <Alert variant="warning" role="status">
            <TriangleAlert />
            <AlertDescription>
              {unread.summary} These rows couldn&rsquo;t be read and are not in the books:
              <ul className="mt-2 list-disc pl-4">
                {unread.rows.map((row) => (
                  <li key={row}>{row}</li>
                ))}
              </ul>
              {unread.more > 0 && <p className="mt-2">And {unread.more.toLocaleString("en-US")} more.</p>}
              <p className="mt-2">Fix them in the file and import it again: the rows already in are skipped.</p>
            </AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            {unread ? "Close" : "Cancel"}
          </Button>
          {/* Not disabled while it runs, so focus stays put if it's refused (R-M60). */}
          <Button onClick={submit} aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Importing…" : "Import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
