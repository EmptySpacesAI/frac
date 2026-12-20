"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { formatQuantity, formatTaxRate, invoiceTotals, lineAmountCents, parseQuantity, parseTaxRate } from "@/lib/documentMath";
import { parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import ItemPick from "@/components/ItemPick";
import type { ItemChoice } from "@/lib/inventory";
import CustomerButton from "./CustomerButton";
import { saveInvoice } from "./actions";

export type FormLine = { description: string; quantityMilli: number; unitPriceCents: number; accountId: string; taxable: boolean; itemId: string | null };
export type FormInvoice = {
  id?: string;
  issued: boolean;
  customerId: string;
  date: string;
  dueDate: string;
  notes: string;
  paymentUrl: string;
  taxName: string;
  taxRateMilli: number;
  lines: FormLine[];
};

type Row = { key: number; description: string; quantity: string; price: string; accountId: string; taxable: boolean; itemId: string };

const dollars = (cents: number) => (cents / 100).toFixed(2);

/** Moves a "YYYY-MM-DD" by whole days, without a zone to shift it. */
function plusDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export default function InvoiceForm({
  workspaceId,
  invoice,
  customers: known,
  accounts,
  items,
  defaultAccountId,
  termsDays,
}: {
  workspaceId: string;
  invoice: FormInvoice;
  customers: Array<{ id: string; name: string }>;
  accounts: AccountOption[];
  items: ItemChoice[];
  defaultAccountId: string;
  termsDays: number;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [pressed, setPressed] = useState<"issue" | "draft" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Array<{ id: string; name: string }>>([]);
  // The list this page was rendered with has a new customer once the action's refresh lands.
  const customers = useMemo(() => [...known, ...added.filter((a) => !known.some((k) => k.id === a.id))], [known, added]);
  const [customerId, setCustomerId] = useState(invoice.customerId);
  const [date, setDate] = useState(invoice.date);
  const [dueDate, setDueDate] = useState(invoice.dueDate);
  // Until a due date is picked, it follows the invoice's own.
  const [duePicked, setDuePicked] = useState(!!invoice.id);
  const [notes, setNotes] = useState(invoice.notes);
  const [paymentUrl, setPaymentUrl] = useState(invoice.paymentUrl);
  const [taxName, setTaxName] = useState(invoice.taxName);
  const [taxRate, setTaxRate] = useState(invoice.taxRateMilli ? formatTaxRate(invoice.taxRateMilli) : "");
  const nextKey = useRef(invoice.lines.length);
  const blank = (): Row => ({ key: nextKey.current++, description: "", quantity: "1", price: "", accountId: defaultAccountId, taxable: true, itemId: "" });
  const [rows, setRows] = useState<Row[]>(() =>
    invoice.lines.length
      ? invoice.lines.map((l, key) => ({
          key, description: l.description, quantity: formatQuantity(l.quantityMilli).replace(/,/g, ""), price: dollars(l.unitPriceCents), accountId: l.accountId, taxable: l.taxable, itemId: l.itemId ?? "",
        }))
      : [{ key: -1, description: "", quantity: "1", price: "", accountId: defaultAccountId, taxable: true, itemId: "" }]
  );
  // This draft's own name, kept until it is saved: a retry after a lost
  // response finds the first one instead of writing a second.
  const reference = useRef<string | null>(null);

  const taxRateMilli = parseTaxRate(taxRate);
  const lines = rows.map((r) => ({
    description: r.description, quantityMilli: parseQuantity(r.quantity) ?? 0, unitPriceCents: parseMoneyInput(r.price) ?? 0, accountId: r.accountId, taxable: r.taxable, itemId: r.itemId || null,
  }));
  const totals = invoiceTotals(lines, taxRateMilli ?? 0);
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  function problem(): [string, string] | null {
    if (!customerId) return ["Pick who the invoice is for, or add them.", "invoice-customer"];
    for (const [i, r] of rows.entries()) {
      if (!r.description.trim()) return [`Line ${i + 1} needs a description.`, `line-${r.key}-description`];
      if (parseQuantity(r.quantity) === null) return [`Line ${i + 1} needs a quantity like 1 or 2.5.`, `line-${r.key}-quantity`];
      if (parseMoneyInput(r.price) === null) return [`Line ${i + 1} needs a price like 1,234.50.`, `line-${r.key}-price`];
      if (!r.accountId) return [`Pick what line ${i + 1} is booked to.`, `line-${r.key}-account`];
    }
    if (taxRateMilli === null) return ["The tax rate is a percentage from 0 to 50.", "invoice-tax-rate"];
    if (totals.totalCents <= 0) return ["The invoice comes to nothing. Give a line a price.", `line-${rows[0].key}-price`];
    return null;
  }

  function submit(issue: boolean) {
    if (pending) return;
    const p = problem();
    if (p) {
      setError(p[0]);
      document.getElementById(p[1])?.focus();
      return;
    }
    setError(null);
    setPressed(issue ? "issue" : "draft");
    if (!invoice.id) reference.current ??= crypto.randomUUID();
    start(async () => {
      const r = await runAction(
        () =>
          saveInvoice({
            workspaceId, id: invoice.id, issue, wasIssued: invoice.issued, customerId, date, dueDate, notes: notes || null, paymentUrl: paymentUrl || null,
            taxName: taxName || null, taxRateMilli: taxRateMilli ?? 0, lines, clientReference: reference.current ?? undefined,
          }),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      toast.success(issue ? `Issued as ${r.number}` : invoice.issued ? "Invoice saved" : "Draft saved");
      router.push(`/invoices/${r.id}`);
    });
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
    >
      <Card className="gap-6 p-5 sm:p-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="invoice-customer">Customer</FieldLabel>
            <div className="flex flex-wrap gap-2">
              {/* Its hidden native select says "" for a customer added this instant, before their option is in it. */}
              <Select value={customerId} onValueChange={(v) => v && setCustomerId(v)}>
                <SelectTrigger id="invoice-customer" className="min-w-0 flex-1" aria-label="Customer">
                  <SelectValue placeholder={customers.length ? "Pick a customer…" : "Add your first customer"} />
                </SelectTrigger>
                <SelectContent>
                  {customers.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <CustomerButton
                workspaceId={workspaceId}
                onAdded={(c) => {
                  setAdded((a) => [...a, c]);
                  setCustomerId(c.id);
                }}
              />
            </div>
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field>
              <FieldLabel htmlFor="invoice-date">Dated</FieldLabel>
              <DatePicker
                id="invoice-date"
                aria-label="Dated"
                value={date}
                onChange={(d) => {
                  setDate(d);
                  if (!duePicked) setDueDate(plusDays(d, termsDays));
                }}
                className="w-full"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="invoice-due">Due</FieldLabel>
              <DatePicker
                id="invoice-due"
                aria-label="Due"
                value={dueDate}
                onChange={(d) => {
                  setDueDate(d);
                  setDuePicked(true);
                }}
                className="w-full"
              />
            </Field>
          </div>
        </div>

        <fieldset className="space-y-4">
          <legend className="text-sm font-medium">What you sold</legend>
          {rows.map((r, i) => (
            <div key={r.key} role="group" aria-label={`Line ${i + 1}`} className="grid grid-cols-2 gap-2 border-t pt-4 sm:grid-cols-[1fr_5rem_7rem_11rem_auto] sm:items-start">
              <Textarea
                id={`line-${r.key}-description`}
                aria-label={`Line ${i + 1} description`}
                placeholder="Website design, October"
                value={r.description}
                onChange={(e) => set(r.key, { description: e.target.value })}
                maxLength={500}
                rows={1}
                className="col-span-2 min-h-9 sm:col-span-1"
              />
              <Input
                id={`line-${r.key}-quantity`}
                aria-label={`Line ${i + 1} quantity`}
                inputMode="decimal"
                value={r.quantity}
                onChange={(e) => set(r.key, { quantity: e.target.value })}
                aria-invalid={(r.quantity !== "" && parseQuantity(r.quantity) === null) || undefined}
                className="text-right font-mono"
              />
              <Input
                id={`line-${r.key}-price`}
                aria-label={`Line ${i + 1} price each, dollars`}
                inputMode="decimal"
                placeholder="0.00"
                value={r.price}
                onChange={(e) => set(r.key, { price: e.target.value })}
                aria-invalid={(r.price !== "" && parseMoneyInput(r.price) === null) || undefined}
                className="text-right font-mono"
              />
              <AccountCombobox
                id={`line-${r.key}-account`}
                aria-label={`Line ${i + 1} booked to`}
                accounts={accounts}
                value={r.accountId}
                onChange={(accountId) => set(r.key, { accountId })}
                groups={[{ type: "INCOME", label: "Income" }]}
                className="col-span-2 w-full sm:col-span-1"
              />
              <div className="col-span-2 flex items-center justify-between gap-2 sm:col-span-1 sm:h-9">
                <span className="min-w-20 text-right font-mono text-sm">
                  <Money cents={lineAmountCents(lines[i].quantityMilli, lines[i].unitPriceCents)} />
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove line ${i + 1}`}
                  aria-disabled={rows.length === 1}
                  onClick={() => rows.length > 1 && setRows((rs) => rs.filter((x) => x.key !== r.key))}
                >
                  <Trash2 />
                </Button>
              </div>
              <ItemPick
                items={items}
                value={r.itemId}
                what="From stock"
                label={`Line ${i + 1}, from stock`}
                onPick={(item) => {
                  const before = items.find((x) => x.id === r.itemId);
                  set(r.key, {
                    itemId: item?.id ?? "",
                    // Its words and price are a start, over nothing but another item's.
                    ...(item && (!r.description.trim() || r.description === before?.name) ? { description: item.name } : {}),
                    ...(item && item.unitPriceCents > 0 && (!r.price.trim() || r.price === (before && dollars(before.unitPriceCents))) ? { price: dollars(item.unitPriceCents) } : {}),
                  });
                }}
              />
              {(taxRateMilli ?? 0) > 0 && (
                <label className="col-span-2 flex w-fit items-center gap-2 text-xs text-muted-foreground sm:col-span-5">
                  <input type="checkbox" checked={r.taxable} onChange={(e) => set(r.key, { taxable: e.target.checked })} className="accent-foreground" />
                  Charge sales tax on this line
                </label>
              )}
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => rows.length < 50 && setRows((rs) => [...rs, blank()])} aria-disabled={rows.length >= 50}>
            <Plus />
            Add a line
          </Button>
        </fieldset>

        <div className="grid gap-6 border-t pt-6 sm:grid-cols-2">
          <div className="grid h-fit grid-cols-2 gap-4">
            <Field>
              <FieldLabel htmlFor="invoice-tax-name">Sales tax, called</FieldLabel>
              <Input id="invoice-tax-name" value={taxName} onChange={(e) => setTaxName(e.target.value)} placeholder="Sales tax" maxLength={40} />
            </Field>
            <Field>
              <FieldLabel htmlFor="invoice-tax-rate">Rate, %</FieldLabel>
              <Input id="invoice-tax-rate" inputMode="decimal" value={taxRate} onChange={(e) => setTaxRate(e.target.value)} placeholder="0" aria-invalid={taxRateMilli === null || undefined} />
            </Field>
            <FieldDescription className="col-span-2">Leave the rate empty if you don&rsquo;t charge it. What you collect is owed to the state, not income.</FieldDescription>
          </div>
          <dl className="space-y-2 text-sm" aria-live="polite">
            <div className="flex justify-between text-muted-foreground"><dt>Subtotal</dt><dd className="font-mono"><Money cents={totals.subtotalCents} /></dd></div>
            <div className="flex justify-between text-muted-foreground"><dt>{taxName || "Sales tax"}</dt><dd className="font-mono"><Money cents={totals.taxCents} /></dd></div>
            <div className="flex justify-between border-t pt-2 text-base font-medium"><dt>Total</dt><dd className="font-mono"><Money cents={totals.totalCents} /></dd></div>
          </dl>
        </div>

        <div className="grid gap-4 border-t pt-6 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="invoice-notes">Note to the customer</FieldLabel>
            <Textarea id="invoice-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} rows={3} />
          </Field>
          <Field>
            <FieldLabel htmlFor="invoice-pay">Payment link</FieldLabel>
            <Input id="invoice-pay" type="url" value={paymentUrl} onChange={(e) => setPaymentUrl(e.target.value)} maxLength={1000} placeholder="https://" />
            <FieldDescription>Your own payment page. A button on the invoice&rsquo;s page opens it.</FieldDescription>
          </Field>
        </div>
      </Card>

      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {/* The one form submit: Enter saves, and never issues. */}
        <Button type="submit" variant={invoice.issued ? "default" : "outline"} aria-disabled={pending}>
          {pending && pressed === "draft" && <Spinner />}
          {invoice.issued ? "Save changes" : "Save draft"}
        </Button>
        {!invoice.issued && (
          <Button type="button" onClick={() => submit(true)} aria-disabled={pending}>
            {pending && pressed === "issue" && <Spinner />}
            Issue invoice
          </Button>
        )}
      </div>
    </form>
  );
}
