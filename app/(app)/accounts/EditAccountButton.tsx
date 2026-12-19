"use client";

import { useId, useState, useTransition } from "react";
import type { Account } from "@prisma/client";
import { CircleAlert, Pencil, Trash2 } from "lucide-react";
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
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";
import { isFeedBank } from "@/lib/accounts";
import { updateAccount, deleteAccount } from "./actions";
import BankAccountField from "./BankAccountField";
import TaxLineField from "./TaxLineField";
import { isTaxCategory, type TaxCategory, type TaxForm } from "@/lib/taxForms";

export default function EditAccountButton({
  account,
  reserved,
  mercuryLive,
  taxForm,
}: {
  // Only what the dialog edits: the whole row went to the browser for every
  // account on the chart (R-L71).
  account: Pick<Account, "id" | "code" | "name" | "description" | "isCash" | "type" | "taxLine">;
  /** The company's tax form, for the tax line's options (lib/companyProfile.ts → taxFormOf). */
  taxForm: TaxForm | null;
  reserved: boolean;
  /** Whether Mercury feeds 1070 yet (lib/settings.ts → mercuryIsLive): until then it's a bank like any other. */
  mercuryLive: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState(account.code);
  const [name, setName] = useState(account.name);
  const [description, setDescription] = useState(account.description ?? "");
  const [bank, setBank] = useState(account.isCash);
  const savedTaxLine: TaxCategory | null = isTaxCategory(account.taxLine) ? account.taxLine : null;
  const [taxLine, setTaxLine] = useState(savedTaxLine);
  const hasTaxLine = account.type === "INCOME" || account.type === "EXPENSE";
  // A feed's own account is a bank whatever the box says; only an asset
  // someone added can be marked or unmarked.
  const bankEditable = account.type === "ASSET" && !isFeedBank(account, mercuryLive);
  const [error, setError] = useState<string | null>(null);
  // Set once Save was pressed with the code or the name empty.
  const [tried, setTried] = useState(false);
  // Save and Delete each get their own transition, so one button's spinner
  // is not the other's (L20).
  const [saving, startSave] = useTransition();
  const [deleting, startDelete] = useTransition();
  const pending = saving || deleting;
  const id = useId();
  // Deleted, its row goes with this dialog: focus goes to the archived list
  // it joined, or on to the page (R-M60).
  const keep = useFocusFallback(() => document.getElementById("archived-accounts"));

  function reset() {
    setCode(account.code);
    setName(account.name);
    setDescription(account.description ?? "");
    setBank(account.isCash);
    setTaxLine(savedTaxLine);
    setError(null);
    setTried(false);
  }

  function close() {
    if (pending) return;
    setOpen(false);
    reset();
  }

  function submit() {
    if (pending) return;
    if (!code.trim() || !name.trim()) {
      // Not a disabled Save that never says why: the empty field says so.
      setTried(true);
      document.getElementById(!code.trim() ? `${id}-code` : `${id}-name`)?.focus();
      return;
    }
    setError(null);
    startSave(async () => {
      const res = await runAction(
        () =>
          updateAccount({
            id: account.id,
            code,
            name,
            description,
            ...(bankEditable ? { bank_account: bank } : {}),
            ...(hasTaxLine ? { tax_line: taxLine } : {}),
          }),
        { quiet: true }
      );
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      toast.success(`Saved ${code.trim()} ${name.trim()}`);
    });
  }

  // Runs once the AlertDialog below has been confirmed.
  function remove() {
    if (pending) return;
    setError(null);
    startDelete(async () => {
      const res = await runAction(() => deleteAccount(account.id), { quiet: true });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      toast.success(
        res.mode === "archived"
          ? `Archived ${account.code} ${account.name}: its history stays, and it can be restored under Archived.`
          : `Deleted ${account.code} ${account.name}`
      );
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) return close();
        // From the account as it is now: renamed elsewhere (over the MCP, in
        // another tab) since this mounted, the old name saved back with a
        // new description would undo the rename.
        reset();
        setOpen(true);
      }}
    >
      <DialogTrigger asChild>
        <Button
          ref={keep}
          variant="ghost"
          size="icon-sm"
          aria-label={`Edit ${account.name}`}
          className="text-muted-foreground"
        >
          <Pencil />
        </Button>
      </DialogTrigger>
      <DialogContent ref={keep} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit account</DialogTitle>
          <DialogDescription>
            {account.code} · {account.name}
          </DialogDescription>
        </DialogHeader>

        <FieldGroup className="gap-4">
          <div className="grid grid-cols-3 gap-3">
            <Field>
              <FieldLabel htmlFor={`${id}-code`}>Code</FieldLabel>
              <Input
                id={`${id}-code`}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                disabled={reserved}
                required
                aria-describedby={
                  [reserved ? `${id}-reserved` : "", tried && !code.trim() ? `${id}-code-error` : "", error ? `${id}-error` : ""]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                aria-invalid={error || (tried && !code.trim()) ? true : undefined}
              />
              {tried && !code.trim() && <FieldError id={`${id}-code-error`}>Give it a code.</FieldError>}
            </Field>
            <Field className="col-span-2">
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                aria-describedby={[tried && !name.trim() ? `${id}-name-error` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
                aria-invalid={error || (tried && !name.trim()) ? true : undefined}
              />
              {tried && !name.trim() && <FieldError id={`${id}-name-error`}>Give it a name.</FieldError>}
            </Field>
          </div>

          <Field>
            <FieldLabel htmlFor={`${id}-description`}>Description</FieldLabel>
            <Input
              id={`${id}-description`}
              placeholder="Optional"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>

          {bankEditable && <BankAccountField checked={bank} onChange={setBank} disabled={pending} />}
          {hasTaxLine && (
            <TaxLineField type={account.type as "INCOME" | "EXPENSE"} form={taxForm} value={taxLine} onChange={setTaxLine} disabled={pending} />
          )}
          {reserved && (
            <p id={`${id}-reserved`} className="text-xs text-muted-foreground">
              The bank feeds and the categoriser book to {account.code}, so its code stays and it can&rsquo;t be
              deleted. Its name and description are yours.
            </p>
          )}
        </FieldGroup>

        {error && (
          <Alert variant="destructive" id={`${id}-error`}>
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter className="sm:justify-between">
          {reserved ? (
            <span />
          ) : (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                {/* Not disabled while it runs: the confirm hands focus back
                    here, and a disabled button can't take it (R-M60). */}
                <Button
                  variant="destructive"
                  aria-disabled={pending}
                  onClick={(e) => pending && e.preventDefault()}
                >
                  {deleting ? <Spinner /> : <Trash2 />}
                  Delete
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    Delete {account.code} {account.name}?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    With history, it&rsquo;s archived: hidden from the chart and the pickers, its
                    history intact on every report, and any rules that categorise to it are
                    forgotten. You can restore it under Archived. With no history, it&rsquo;s
                    deleted.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={remove}>
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="outline" onClick={close} aria-disabled={pending}>
              Cancel
            </Button>
            {/* Never disabled: pressed early it says what's missing (and
                while it runs, focus stays put if it's refused, R-M60). */}
            <Button onClick={submit} aria-disabled={pending}>
              {saving && <Spinner />}
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
