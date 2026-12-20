"use client";

import { useState, useTransition } from "react";
import { CircleAlert, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { runAction } from "@/lib/runAction";
import { saveCustomer } from "./actions";

type Customer = { id: string; name: string; email: string | null; address: string | null };

/** Adds a customer, or changes one. `onAdded` gives a new one back to the invoice being written. */
export default function CustomerButton({
  workspaceId,
  customer,
  onAdded,
  variant = customer ? "ghost" : onAdded ? "outline" : "default",
}: {
  workspaceId: string;
  customer?: Customer;
  onAdded?: (c: { id: string; name: string }) => void;
  variant?: React.ComponentProps<typeof Button>["variant"];
}) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(customer?.name ?? "");
  const [email, setEmail] = useState(customer?.email ?? "");
  const [address, setAddress] = useState(customer?.address ?? "");

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    // Opened afresh: what is saved, not what was typed and cancelled.
    if (o) {
      setError(null);
      setName(customer?.name ?? "");
      setEmail(customer?.email ?? "");
      setAddress(customer?.address ?? "");
    }
  }

  function submit() {
    if (pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => saveCustomer({ workspaceId, id: customer?.id, name, email: email || null, address: address || null }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success(customer ? "Customer saved" : "Customer added");
      onAdded?.({ id: r.id, name: name.trim() });
    });
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        {customer ? (
          <Button type="button" variant={variant} size="icon-sm" aria-label={`Change ${customer.name}`}>
            <Pencil />
          </Button>
        ) : (
          <Button type="button" variant={variant}>
            <Plus />
            New customer
          </Button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{customer ? "Change a customer" : "Add a customer"}</DialogTitle>
          <DialogDescription>
            {customer ? "Invoices already issued keep the name and address they were issued with." : "Who you are billing."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            // The dialog can sit inside the invoice's own form.
            e.stopPropagation();
            submit();
          }}
        >
          <Field>
            <FieldLabel htmlFor="customer-name">Name</FieldLabel>
            <Input id="customer-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required autoComplete="off" />
          </Field>
          <Field>
            <FieldLabel htmlFor="customer-email">Email</FieldLabel>
            <Input id="customer-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} autoComplete="off" />
            <FieldDescription>Where their invoices are sent, if you send them from here.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="customer-address">Address</FieldLabel>
            <Textarea id="customer-address" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} rows={3} />
          </Field>
          {error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => change(false)} aria-disabled={pending}>Cancel</Button>
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {customer ? "Save" : "Add customer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
