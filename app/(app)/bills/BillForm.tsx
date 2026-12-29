"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import ItemPick from "@/components/ItemPick";
import { invalid, lineFieldId, RequiredMark, useFieldProblem, useLineRows } from "@/components/invoices/formLines";
import { formatQuantity, parseQuantity } from "@/lib/documentMath";
import type { ItemChoice } from "@/lib/inventory";
import { dollarsInput, parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { saveBill } from "./actions";

type FormBill = {
  id?: string;
  /** Its `updatedAt` as this page loaded it: a change somebody saved since isn't written over. */
  seen?: string;
  vendorName: string;
  number: string;
  date: string;
  dueDate: string;
  notes: string;
  lines: Array<{ description: string | null; amountCents: number; accountId: string; itemId: string | null; quantityMilli: number | null }>;
};

type Row = { key: number; description: string; amount: string; accountId: string; itemId: string; quantity: string };

const GROUPS = [
  { type: "EXPENSE" as const, label: "Expenses" },
  { type: "ASSET" as const, label: "Something it bought" },
];

export default function BillForm({ workspaceId, bill, accounts, vendors, items }: { workspaceId: string; bill: FormBill; accounts: AccountOption[]; vendors: string[]; items: ItemChoice[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const problem = useFieldProblem();
  const [vendorName, setVendorName] = useState(bill.vendorName);
  const [number, setNumber] = useState(bill.number);
  const [date, setDate] = useState(bill.date);
  const [dueDate, setDueDate] = useState(bill.dueDate);
  const [duePicked, setDuePicked] = useState(!!bill.id);
  const [notes, setNotes] = useState(bill.notes);
  const { rows, set, add, remove, full } = useLineRows<Row>(() =>
    bill.lines.length
      ? bill.lines.map((l, key) => ({ key, description: l.description ?? "", amount: dollarsInput(l.amountCents), accountId: l.accountId, itemId: l.itemId ?? "", quantity: l.quantityMilli ? formatQuantity(l.quantityMilli).replace(/,/g, "") : "" }))
      : [{ key: 0, description: "", amount: "", accountId: "", itemId: "", quantity: "" }]
  );
  // This bill's own name until it is saved: a retry after a lost response finds the first one instead of writing a second.
  const reference = useRef<string | null>(null);
  const total = rows.reduce((s, r) => s + (parseMoneyInput(r.amount) ?? 0), 0);

  function wrong(): [string, string] | null {
    if (!vendorName.trim()) return ["Say who the bill is from.", "bill-vendor"];
    for (const [i, r] of rows.entries()) {
      if (!parseMoneyInput(r.amount)) return [`Line ${i + 1} needs an amount like 1,234.50.`, lineFieldId(r.key, "amount")];
      if (r.itemId && parseQuantity(r.quantity) === null) return [`Say how many line ${i + 1} brought in, like 12 or 2.5.`, lineFieldId(r.key, "quantity")];
      if (!r.accountId) return [`Pick what line ${i + 1} was for.`, lineFieldId(r.key, "account")];
    }
    return null;
  }

  /**
   * What is wrong with line `r`, and with which of its fields: what Save
   * refused, or a figure that can't be read as it is typed. Said under the
   * line, so the field is never marked without its reason.
   */
  function lineProblem(r: Row, i: number): { fieldId: string; message: string } | null {
    return (
      problem.onLine(r.key) ??
      (r.amount !== "" && parseMoneyInput(r.amount) === null
        ? { fieldId: lineFieldId(r.key, "amount"), message: `Line ${i + 1} needs an amount like 1,234.50.` }
        : r.itemId && r.quantity !== "" && parseQuantity(r.quantity) === null
          ? { fieldId: lineFieldId(r.key, "quantity"), message: `Say how many line ${i + 1} brought in, like 12 or 2.5.` }
          : null)
    );
  }

  function submit() {
    if (pending) return;
    const p = wrong();
    if (p) return problem.refuse(p[0], p[1]);
    problem.clear();
    if (!bill.id) reference.current ??= crypto.randomUUID();
    start(async () => {
      const r = await runAction(
        () =>
          saveBill({
            workspaceId, id: bill.id, seen: bill.seen, vendorName, number: number || null, date, dueDate, notes: notes || null,
            lines: rows.map((l) => ({ description: l.description || null, amountCents: parseMoneyInput(l.amount) ?? 0, accountId: l.accountId, itemId: l.itemId || null, quantityMilli: l.itemId ? parseQuantity(l.quantity) : null })),
            clientReference: reference.current ?? undefined,
          }),
        { quiet: true }
      );
      if (!r.ok) return problem.refuse(r.error);
      toast.success("Bill saved");
      router.push(`/bills/${r.id}`);
    });
  }

  return (
    <form
      className="space-y-6"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Card className="gap-6 p-5 sm:p-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field>
            <FieldLabel htmlFor="bill-vendor">
              <span>
                Who it is from
                <RequiredMark />
              </span>
            </FieldLabel>
            <Input
              id="bill-vendor"
              list="bill-vendors"
              value={vendorName}
              onChange={(e) => setVendorName(e.target.value)}
              maxLength={120}
              autoComplete="off"
              placeholder="Maple Supply"
              aria-required
              {...invalid("bill-vendor", problem.on("bill-vendor") ? { fieldId: "bill-vendor" } : null)}
            />
            {problem.on("bill-vendor") && <FieldError id="bill-vendor-error">{problem.on("bill-vendor")}</FieldError>}
            <datalist id="bill-vendors">
              {vendors.map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </Field>
          <Field>
            <FieldLabel htmlFor="bill-number">Number on it</FieldLabel>
            <Input id="bill-number" value={number} onChange={(e) => setNumber(e.target.value)} maxLength={60} autoComplete="off" placeholder="Optional" />
          </Field>
          <Field>
            <FieldLabel htmlFor="bill-date">
              <span>
                Dated
                <RequiredMark />
              </span>
            </FieldLabel>
            <DatePicker
              id="bill-date"
              // A button can't carry aria-required, so its name says it.
              aria-label="Dated (required)"
              value={date}
              onChange={(d) => {
                setDate(d);
                if (!duePicked) setDueDate(d);
              }}
              className="w-full"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="bill-due">
              <span>
                Due
                <RequiredMark />
              </span>
            </FieldLabel>
            <DatePicker
              id="bill-due"
              aria-label="Due (required)"
              value={dueDate}
              onChange={(d) => {
                setDueDate(d);
                setDuePicked(true);
              }}
              className="w-full"
            />
          </Field>
        </div>

        <fieldset className="space-y-4">
          <legend className="text-sm font-medium">What it was for</legend>
          {rows.map((r, i) => {
            const at = lineProblem(r, i);
            return (
            <div key={r.key} role="group" aria-label={`Line ${i + 1}`} className="grid grid-cols-[1fr_auto] gap-2 border-t pt-4 sm:grid-cols-[14rem_1fr_8rem_auto]">
              <AccountCombobox
                id={lineFieldId(r.key, "account")}
                aria-label={`What line ${i + 1} was for`}
                aria-required
                {...invalid(lineFieldId(r.key, "account"), at)}
                accounts={accounts}
                value={r.accountId}
                // Goods for stock are filed to Inventory. Filed elsewhere, the line isn't for stock.
                onChange={(accountId) => set(r.key, { accountId, itemId: "", quantity: "" })}
                groups={GROUPS}
                className="col-span-2 w-full sm:col-span-1"
              />
              <Input
                aria-label={`Line ${i + 1} description`}
                placeholder="Description (optional)"
                value={r.description}
                onChange={(e) => set(r.key, { description: e.target.value })}
                maxLength={500}
                className="col-span-2 sm:col-span-1"
              />
              <Input
                id={lineFieldId(r.key, "amount")}
                aria-label={`Line ${i + 1} amount, dollars`}
                aria-required
                inputMode="decimal"
                placeholder="0.00"
                value={r.amount}
                onChange={(e) => set(r.key, { amount: e.target.value })}
                {...invalid(lineFieldId(r.key, "amount"), at)}
                className="text-right font-mono"
              />
              <Button
                id={lineFieldId(r.key, "remove")}
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove line ${i + 1}`}
                aria-disabled={rows.length === 1}
                onClick={() => remove(r.key)}
              >
                <Trash2 />
              </Button>
              <ItemPick
                items={items}
                value={r.itemId}
                what="Into stock"
                label={`Line ${i + 1}, into stock`}
                onPick={(item) => set(r.key, item ? { itemId: item.id, accountId: item.inventoryAccountId } : { itemId: "", quantity: "", accountId: "" })}
              >
                {r.itemId && (
                  <label className="flex items-center gap-2">
                    How many came in
                    <Input
                      id={lineFieldId(r.key, "quantity")}
                      inputMode="decimal"
                      value={r.quantity}
                      onChange={(e) => set(r.key, { quantity: e.target.value })}
                      aria-required
                      {...invalid(lineFieldId(r.key, "quantity"), at)}
                      className="h-8 w-20 text-right font-mono"
                    />
                  </label>
                )}
              </ItemPick>
              {at && <FieldError id={`${at.fieldId}-error`} className="col-span-full">{at.message}</FieldError>}
            </div>
            );
          })}
          <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-disabled={full}
              // A new line starts on the account of the one above, unless that one is stock's.
              onClick={() => add((key, rs) => ({ key, description: "", amount: "", accountId: rs[rs.length - 1].itemId ? "" : rs[rs.length - 1].accountId, itemId: "", quantity: "" }))}
            >
              <Plus />
              Add a line
            </Button>
            <p className="text-base font-medium" aria-live="polite">
              Total <span className="ml-4 font-mono"><Money cents={total} /></span>
            </p>
          </div>
          <FieldDescription>Sales tax you were charged is part of the cost: add it to the line it is on.</FieldDescription>
        </fieldset>

        <Field className="border-t pt-6">
          <FieldLabel htmlFor="bill-notes">Note</FieldLabel>
          <Textarea id="bill-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} rows={2} placeholder="For your own use" />
        </Field>
      </Card>

      {problem.general && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{problem.general}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end">
        <Button type="submit" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Saving…" : bill.id ? "Save changes" : "Save bill"}
        </Button>
      </div>
    </form>
  );
}
