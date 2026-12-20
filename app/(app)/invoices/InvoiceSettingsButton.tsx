"use client";

import { useState, useTransition } from "react";
import { CircleAlert, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { formatTaxRate, parseTaxRate } from "@/lib/documentMath";
import type { InvoiceDefaults } from "@/lib/invoices";
import { runAction } from "@/lib/runAction";
import { saveInvoiceDefaults } from "./actions";

const asForm = (d: InvoiceDefaults) => ({
  prefix: d.prefix,
  nextNumber: String(d.nextNumber),
  termsDays: String(d.termsDays),
  fromDetails: d.fromDetails ?? "",
  notes: d.notes ?? "",
  paymentUrl: d.paymentUrl ?? "",
  taxName: d.taxName ?? "",
  taxRate: d.taxRateMilli ? formatTaxRate(d.taxRateMilli) : "",
});

/** What every new invoice starts from: numbering, days to pay, your details, how to pay, sales tax. */
export default function InvoiceSettingsButton({ workspaceId, defaults }: { workspaceId: string; defaults: InvoiceDefaults }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [f, setForm] = useState(asForm(defaults));
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...f, [k]: e.target.value });

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (o) {
      setError(null);
      setForm(asForm(defaults));
    }
  }

  function submit() {
    if (pending) return;
    const taxRateMilli = parseTaxRate(f.taxRate);
    if (taxRateMilli === null) return setError("The tax rate is a percentage from 0 to 50, with at most three decimals.");
    if (!/^\d{1,8}$/.test(f.nextNumber.trim())) return setError("The next number is a whole number from 1.");
    if (!/^\d{1,3}$/.test(f.termsDays.trim())) return setError("Days to pay is from 0 to 365.");
    setError(null);
    start(async () => {
      const r = await runAction(
        () =>
          saveInvoiceDefaults({
            workspaceId, prefix: f.prefix.trim(), nextNumber: Number(f.nextNumber), termsDays: Number(f.termsDays),
            fromDetails: f.fromDetails || null, notes: f.notes || null, paymentUrl: f.paymentUrl || null, taxName: f.taxName || null, taxRateMilli,
          }),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success("Invoice settings saved");
    });
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <Settings2 />
          Settings
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Invoice settings</DialogTitle>
          <DialogDescription>What a new invoice starts with. Invoices already issued don&rsquo;t change.</DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid grid-cols-3 gap-4">
            <Field>
              <FieldLabel htmlFor="inv-prefix">Prefix</FieldLabel>
              <Input id="inv-prefix" value={f.prefix} onChange={set("prefix")} maxLength={10} />
            </Field>
            <Field>
              <FieldLabel htmlFor="inv-next">Next number</FieldLabel>
              <Input id="inv-next" inputMode="numeric" value={f.nextNumber} onChange={set("nextNumber")} maxLength={8} />
            </Field>
            <Field>
              <FieldLabel htmlFor="inv-terms">Days to pay</FieldLabel>
              <Input id="inv-terms" inputMode="numeric" value={f.termsDays} onChange={set("termsDays")} maxLength={3} />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="inv-from">Your details</FieldLabel>
            <Textarea id="inv-from" value={f.fromDetails} onChange={set("fromDetails")} maxLength={500} rows={3} placeholder={"12 Main Street\nSpringfield, IL 62701"} />
            <FieldDescription>Printed under your company&rsquo;s name: address, phone, tax number.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="inv-pay">Payment link</FieldLabel>
            <Input id="inv-pay" type="url" value={f.paymentUrl} onChange={set("paymentUrl")} maxLength={1000} placeholder="https://" />
            <FieldDescription>Your own page at Stripe, Square, PayPal or your bank. Shown as a button on the invoice&rsquo;s page.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="inv-notes">Note</FieldLabel>
            <Textarea id="inv-notes" value={f.notes} onChange={set("notes")} maxLength={2000} rows={2} placeholder="Checks payable to…" />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field>
              <FieldLabel htmlFor="inv-tax-name">Sales tax, called</FieldLabel>
              <Input id="inv-tax-name" value={f.taxName} onChange={set("taxName")} maxLength={40} placeholder="Sales tax" />
            </Field>
            <Field>
              <FieldLabel htmlFor="inv-tax-rate">Rate, %</FieldLabel>
              <Input id="inv-tax-rate" inputMode="decimal" value={f.taxRate} onChange={set("taxRate")} placeholder="0" />
            </Field>
          </div>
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
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
