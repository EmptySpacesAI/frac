"use client";

import { useId, useState, useTransition } from "react";
import { CircleAlert, Plus } from "lucide-react";
import { toast } from "sonner";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { createAccount } from "./actions";
import BankAccountField from "./BankAccountField";
import TaxLineField from "./TaxLineField";
import type { TaxCategory, TaxForm } from "@/lib/taxForms";
import type { AccountType } from "@/lib/types";
import { BRAND } from "@/lib/brand";

const TYPES: { value: AccountType; label: string }[] = [
  { value: "ASSET", label: "Asset" },
  { value: "LIABILITY", label: "Liability" },
  { value: "EQUITY", label: "Equity" },
  { value: "INCOME", label: "Income" },
  { value: "EXPENSE", label: "Expense" },
];

export default function NewAccountButton({ workspaceId, taxForm }: { workspaceId: string; taxForm: TaxForm | null }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [type, setType] = useState<AccountType>("EXPENSE");
  const [description, setDescription] = useState("");
  const [bank, setBank] = useState(false);
  const [taxLine, setTaxLine] = useState<TaxCategory | null>(null);
  const hasTaxLine = type === "INCOME" || type === "EXPENSE";
  const [error, setError] = useState<string | null>(null);
  // Set once Create was pressed with the code or the name empty.
  const [tried, setTried] = useState(false);
  const [pending, start] = useTransition();
  const id = useId();

  function reset() {
    setCode("");
    setName("");
    setType("EXPENSE");
    setDescription("");
    setBank(false);
    setTaxLine(null);
    setError(null);
    setTried(false);
  }

  function submit() {
    if (pending) return;
    if (!code.trim() || !name.trim()) {
      // Not a disabled Create that never says why: the empty field says so.
      setTried(true);
      document.getElementById(!code.trim() ? `${id}-code` : `${id}-name`)?.focus();
      return;
    }
    setError(null);
    start(async () => {
      const res = await runAction(
        () =>
          createAccount(workspaceId, {
            code,
            name,
            type,
            description,
            bank_account: type === "ASSET" && bank,
            ...(hasTaxLine ? { tax_line: taxLine } : {}),
          }),
        { quiet: true }
      );
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      reset();
      toast.success(`Added ${code.trim()} ${name.trim()}`);
    });
  }

  return (
    // Closing keeps the draft (only a successful create resets it), and a
    // pending create can't be dismissed.
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o || !pending) setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button>
          <Plus />
          New account
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New account</DialogTitle>
          <DialogDescription>
            Add a category to your chart of accounts — or a bank {BRAND.name} has no feed for, as an asset.
          </DialogDescription>
        </DialogHeader>

        <FieldGroup className="gap-4">
          <div className="grid grid-cols-3 gap-3">
            <Field>
              <FieldLabel htmlFor={`${id}-code`}>Code</FieldLabel>
              <Input
                id={`${id}-code`}
                placeholder="5050"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
                aria-describedby={[tried && !code.trim() ? `${id}-code-error` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
                aria-invalid={error || (tried && !code.trim()) ? true : undefined}
              />
              {tried && !code.trim() && <FieldError id={`${id}-code-error`}>Give it a code.</FieldError>}
            </Field>
            <Field className="col-span-2">
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                placeholder="Subscriptions"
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
            <FieldLabel htmlFor={`${id}-type`}>Type</FieldLabel>
            <Select value={type} onValueChange={(v) => {
                // A tax line is an income line or an expense line: it doesn't carry over to another type.
                setType(v as AccountType);
                setTaxLine(null);
              }}
            >
              <SelectTrigger id={`${id}-type`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TYPES.map((t) => (
                  <SelectItem key={t.value} value={t.value}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor={`${id}-description`}>Description</FieldLabel>
            <Input
              id={`${id}-description`}
              placeholder="Optional"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>

          {type === "ASSET" && <BankAccountField checked={bank} onChange={setBank} disabled={pending} />}
          {hasTaxLine && <TaxLineField type={type} form={taxForm} value={taxLine} onChange={setTaxLine} disabled={pending} />}
        </FieldGroup>

        {error && (
          <Alert variant="destructive" id={`${id}-error`}>
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            Cancel
          </Button>
          {/* Never disabled: pressed early it says what's missing, and while
              it runs focus stays put if it's refused (R-M60). */}
          <Button onClick={submit} aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Saving…" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
