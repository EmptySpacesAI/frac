"use client";

import { useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/FormDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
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

type FieldName = keyof ReturnType<typeof asForm>;

/** Which field a refusal is about, by what lib/invoices.ts says of each; null for one about none of them. */
function fieldOf(message: string): FieldName | null {
  const m = message.toLowerCase();
  return m.includes("prefix") ? "prefix"
    : m.includes("next number") ? "nextNumber"
    : m.includes("days to pay") ? "termsDays"
    : m.includes("your details") ? "fromDetails"
    : m.includes("payment link") ? "paymentUrl"
    : m.includes("tax rate") ? "taxRate"
    : m.includes("tax's name") ? "taxName"
    : m.includes("note") ? "notes"
    : null;
}

/** What every new invoice starts from: numbering, days to pay, your details, how to pay, sales tax. */
export default function InvoiceSettingsButton({ workspaceId, defaults }: { workspaceId: string; defaults: InvoiceDefaults }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [problem, setProblem] = useState<{ field: FieldName | null; message: string } | null>(null);
  const [f, setForm] = useState(asForm(defaults));
  const form = useRef<HTMLFormElement>(null);
  const set = (k: FieldName) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...f, [k]: e.target.value });
  const errorOn = (k: FieldName) => (problem?.field === k ? problem.message : null);

  /** Says what is wrong beside the field it is about, and puts focus there. */
  function refuse(message: string) {
    flushSync(() => setProblem({ field: fieldOf(message), message }));
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (o) {
      setProblem(null);
      setForm(asForm(defaults));
    }
  }

  function submit() {
    if (pending) return;
    const taxRateMilli = parseTaxRate(f.taxRate);
    if (!/^\d{1,8}$/.test(f.nextNumber.trim())) return refuse("The next number is a whole number from 1.");
    if (!/^\d{1,3}$/.test(f.termsDays.trim())) return refuse("Days to pay is from 0 to 365.");
    if (taxRateMilli === null) return refuse("The tax rate is a percentage from 0 to 50, with at most three decimals.");
    setProblem(null);
    start(async () => {
      const r = await runAction(
        () =>
          saveInvoiceDefaults({
            workspaceId, prefix: f.prefix.trim(), nextNumber: Number(f.nextNumber), termsDays: Number(f.termsDays),
            fromDetails: f.fromDetails || null, notes: f.notes || null, paymentUrl: f.paymentUrl || null, taxName: f.taxName || null, taxRateMilli,
          }),
        { quiet: true }
      );
      if (!r.ok) return refuse(r.error);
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
          ref={form}
          className="contents"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid grid-cols-3 gap-4">
            <FormField label="Prefix" error={errorOn("prefix")}>
              {(a) => <Input {...a} value={f.prefix} onChange={set("prefix")} maxLength={10} />}
            </FormField>
            <FormField label="Next number" required error={errorOn("nextNumber")}>
              {(a) => <Input {...a} inputMode="numeric" value={f.nextNumber} onChange={set("nextNumber")} maxLength={8} />}
            </FormField>
            <FormField label="Days to pay" required error={errorOn("termsDays")}>
              {(a) => <Input {...a} inputMode="numeric" value={f.termsDays} onChange={set("termsDays")} maxLength={3} />}
            </FormField>
          </div>
          <FormField label="Your details" hint={<>Printed under your company&rsquo;s name: address, phone, tax number.</>} error={errorOn("fromDetails")}>
            {(a) => <Textarea {...a} value={f.fromDetails} onChange={set("fromDetails")} maxLength={500} rows={3} placeholder={"12 Main Street\nSpringfield, IL 62701"} />}
          </FormField>
          <FormField
            label="Payment link"
            hint={<>Your own page at Stripe, Square, PayPal or your bank. Shown as a button on the invoice&rsquo;s page.</>}
            error={errorOn("paymentUrl")}
          >
            {(a) => <Input {...a} type="url" value={f.paymentUrl} onChange={set("paymentUrl")} maxLength={1000} placeholder="https://" />}
          </FormField>
          <FormField label="Note" error={errorOn("notes")}>
            {(a) => <Textarea {...a} value={f.notes} onChange={set("notes")} maxLength={2000} rows={2} placeholder="Checks payable to…" />}
          </FormField>
          <div className="grid grid-cols-2 gap-4">
            <FormField label="Sales tax, called" error={errorOn("taxName")}>
              {(a) => <Input {...a} value={f.taxName} onChange={set("taxName")} maxLength={40} placeholder="Sales tax" />}
            </FormField>
            <FormField label="Rate, %" error={errorOn("taxRate")}>
              {(a) => <Input {...a} inputMode="decimal" value={f.taxRate} onChange={set("taxRate")} placeholder="0" />}
            </FormField>
          </div>
          {problem && !problem.field && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{problem.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => change(false)} aria-disabled={pending}>Cancel</Button>
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
