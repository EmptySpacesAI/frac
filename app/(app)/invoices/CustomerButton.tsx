"use client";

import { useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert, Plus } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/FormDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { runAction } from "@/lib/runAction";
import { saveCustomer } from "./actions";

type Customer = { id: string; name: string; email: string | null; address: string | null };
type FieldName = "name" | "email" | "address";

/** Which field a refusal is about, by what lib/invoices.ts says of each; null for one about none of them. */
function fieldOf(message: string): FieldName | null {
  return /\bname\b/i.test(message) ? "name" : /\bemail\b/i.test(message) ? "email" : /\baddress\b/i.test(message) ? "address" : null;
}

/**
 * The fields of a customer and their Save. Mounted only while its dialog is
 * open, so each opening starts from what is saved, not from what was typed
 * and cancelled. `reference` outlives it: a save that got no answer, sent
 * again after closing and reopening, still finds the first.
 */
function CustomerFields({
  workspaceId,
  customer,
  reference,
  onBusy,
  onClose,
  onAdded,
}: {
  workspaceId: string;
  customer?: Customer;
  reference: React.RefObject<string | null>;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
  onAdded?: (c: { id: string; name: string }) => void;
}) {
  const [pending, start] = useTransition();
  const [problem, setProblem] = useState<{ field: FieldName | null; message: string } | null>(null);
  const [name, setName] = useState(customer?.name ?? "");
  const [email, setEmail] = useState(customer?.email ?? "");
  const [address, setAddress] = useState(customer?.address ?? "");
  const form = useRef<HTMLFormElement>(null);
  const errorOn = (field: FieldName) => (problem?.field === field ? problem.message : null);

  function refuse(message: string) {
    flushSync(() => setProblem({ field: fieldOf(message), message }));
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }

  function submit() {
    if (pending) return;
    if (!name.trim()) return refuse("Give the customer a name.");
    setProblem(null);
    if (!customer) reference.current ??= crypto.randomUUID();
    const clientReference = customer ? undefined : (reference.current ?? undefined);
    onBusy(true);
    start(async () => {
      const r = await runAction(() => saveCustomer({ workspaceId, id: customer?.id, name, email: email || null, address: address || null, clientReference }), { quiet: true });
      onBusy(false);
      if (!r.ok) return refuse(r.error);
      reference.current = null;
      onClose();
      toast.success(customer ? "Customer saved" : "Customer added");
      onAdded?.({ id: r.id, name: name.trim() });
    });
  }

  return (
    <form
      ref={form}
      className="contents"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        // The dialog can sit inside the invoice's own form.
        e.stopPropagation();
        submit();
      }}
    >
      <FormField label="Name" required error={errorOn("name")}>
        {(a) => <Input {...a} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="off" />}
      </FormField>
      <FormField label="Email" hint="Where their invoices are sent, if you send them from here." error={errorOn("email")}>
        {(a) => <Input {...a} type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} autoComplete="off" />}
      </FormField>
      <FormField label="Address" error={errorOn("address")}>
        {(a) => <Textarea {...a} value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} rows={3} />}
      </FormField>
      {problem && !problem.field && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{problem.message}</AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => !pending && onClose()} aria-disabled={pending}>Cancel</Button>
        <Button type="submit" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Saving…" : customer ? "Save" : "Add customer"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The dialog that adds a customer or changes one, opened by whoever holds
 * `open`: its own button below, or a row's menu (pass `onCloseAutoFocus` to
 * send focus back to the menu, which no Trigger does for it).
 */
export function CustomerDialog({
  workspaceId,
  customer,
  open,
  onOpenChange,
  onAdded,
  onCloseAutoFocus,
  children,
}: {
  workspaceId: string;
  customer?: Customer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded?: (c: { id: string; name: string }) => void;
  onCloseAutoFocus?: (e: Event) => void;
  /** A DialogTrigger, when the dialog has its own button. */
  children?: React.ReactNode;
}) {
  const busy = useRef(false);
  const reference = useRef<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(o) => !busy.current && onOpenChange(o)}>
      {children}
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{customer ? "Change a customer" : "Add a customer"}</DialogTitle>
          <DialogDescription>
            {customer ? "Invoices already issued keep the name and address they were issued with." : "Who you are billing."}
          </DialogDescription>
        </DialogHeader>
        <CustomerFields
          workspaceId={workspaceId}
          customer={customer}
          reference={reference}
          onBusy={(b) => {
            busy.current = b;
          }}
          onClose={() => onOpenChange(false)}
          onAdded={onAdded}
        />
      </DialogContent>
    </Dialog>
  );
}

/** Adds a customer. `onAdded` gives the new one back to the invoice being written. */
export default function CustomerButton({ workspaceId, onAdded }: { workspaceId: string; onAdded?: (c: { id: string; name: string }) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <CustomerDialog workspaceId={workspaceId} open={open} onOpenChange={setOpen} onAdded={onAdded}>
      <DialogTrigger asChild>
        <Button type="button" variant={onAdded ? "outline" : "default"}>
          <Plus />
          New customer
        </Button>
      </DialogTrigger>
    </CustomerDialog>
  );
}
