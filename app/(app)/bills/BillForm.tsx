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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import ItemPick from "@/components/ItemPick";
import { formatQuantity, parseQuantity } from "@/lib/documentMath";
import type { ItemChoice } from "@/lib/inventory";
import { parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { saveBill } from "./actions";

export type FormBill = {
  id?: string;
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
  const [error, setError] = useState<string | null>(null);
  const [vendorName, setVendorName] = useState(bill.vendorName);
  const [number, setNumber] = useState(bill.number);
  const [date, setDate] = useState(bill.date);
  const [dueDate, setDueDate] = useState(bill.dueDate);
  const [duePicked, setDuePicked] = useState(!!bill.id);
  const [notes, setNotes] = useState(bill.notes);
  const nextKey = useRef(Math.max(1, bill.lines.length));
  const [rows, setRows] = useState<Row[]>(() =>
    bill.lines.length
      ? bill.lines.map((l, key) => ({ key, description: l.description ?? "", amount: (l.amountCents / 100).toFixed(2), accountId: l.accountId, itemId: l.itemId ?? "", quantity: l.quantityMilli ? formatQuantity(l.quantityMilli).replace(/,/g, "") : "" }))
      : [{ key: 0, description: "", amount: "", accountId: "", itemId: "", quantity: "" }]
  );
  // This bill's own name until it is saved: a retry after a lost response finds the first one instead of writing a second.
  const reference = useRef<string | null>(null);
  const total = rows.reduce((s, r) => s + (parseMoneyInput(r.amount) ?? 0), 0);
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  function problem(): [string, string] | null {
    if (!vendorName.trim()) return ["Say who the bill is from.", "bill-vendor"];
    for (const [i, r] of rows.entries()) {
      if (!parseMoneyInput(r.amount)) return [`Line ${i + 1} needs an amount like 1,234.50.`, `line-${r.key}-amount`];
      if (r.itemId && parseQuantity(r.quantity) === null) return [`Say how many line ${i + 1} brought in, like 12 or 2.5.`, `line-${r.key}-quantity`];
      if (!r.accountId) return [`Pick what line ${i + 1} was for.`, `line-${r.key}-account`];
    }
    return null;
  }

  function submit() {
    if (pending) return;
    const p = problem();
    if (p) {
      setError(p[0]);
      document.getElementById(p[1])?.focus();
      return;
    }
    setError(null);
    if (!bill.id) reference.current ??= crypto.randomUUID();
    start(async () => {
      const r = await runAction(
        () =>
          saveBill({
            workspaceId, id: bill.id, vendorName, number: number || null, date, dueDate, notes: notes || null,
            lines: rows.map((l) => ({ description: l.description || null, amountCents: parseMoneyInput(l.amount) ?? 0, accountId: l.accountId, itemId: l.itemId || null, quantityMilli: l.itemId ? parseQuantity(l.quantity) : null })),
            clientReference: reference.current ?? undefined,
          }),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      toast.success("Bill saved");
      router.push(`/bills/${r.id}`);
    });
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Card className="gap-6 p-5 sm:p-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field>
            <FieldLabel htmlFor="bill-vendor">Who it is from</FieldLabel>
            <Input id="bill-vendor" list="bill-vendors" value={vendorName} onChange={(e) => setVendorName(e.target.value)} maxLength={120} autoComplete="off" placeholder="Maple Supply" />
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
            <FieldLabel htmlFor="bill-date">Dated</FieldLabel>
            <DatePicker
              id="bill-date"
              aria-label="Dated"
              value={date}
              onChange={(d) => {
                setDate(d);
                if (!duePicked) setDueDate(d);
              }}
              className="w-full"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="bill-due">Due</FieldLabel>
            <DatePicker
              id="bill-due"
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

        <fieldset className="space-y-4">
          <legend className="text-sm font-medium">What it was for</legend>
          {rows.map((r, i) => (
            <div key={r.key} role="group" aria-label={`Line ${i + 1}`} className="grid grid-cols-[1fr_auto] gap-2 border-t pt-4 sm:grid-cols-[14rem_1fr_8rem_auto]">
              <AccountCombobox
                id={`line-${r.key}-account`}
                aria-label={`What line ${i + 1} was for`}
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
                id={`line-${r.key}-amount`}
                aria-label={`Line ${i + 1} amount, dollars`}
                inputMode="decimal"
                placeholder="0.00"
                value={r.amount}
                onChange={(e) => set(r.key, { amount: e.target.value })}
                aria-invalid={(r.amount !== "" && parseMoneyInput(r.amount) === null) || undefined}
                className="text-right font-mono"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove line ${i + 1}`}
                aria-disabled={rows.length === 1}
                onClick={() => rows.length > 1 && setRows((rs) => rs.filter((x) => x.key !== r.key))}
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
                      id={`line-${r.key}-quantity`}
                      inputMode="decimal"
                      value={r.quantity}
                      onChange={(e) => set(r.key, { quantity: e.target.value })}
                      aria-invalid={(r.quantity !== "" && parseQuantity(r.quantity) === null) || undefined}
                      className="h-8 w-20 text-right font-mono"
                    />
                  </label>
                )}
              </ItemPick>
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-disabled={rows.length >= 50}
              onClick={() => {
                if (rows.length >= 50) return;
                const key = nextKey.current++;
                setRows((rs) => [...rs, { key, description: "", amount: "", accountId: rs[rs.length - 1].itemId ? "" : rs[rs.length - 1].accountId, itemId: "", quantity: "" }]);
              }}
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

      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end">
        <Button type="submit" aria-disabled={pending}>
          {pending && <Spinner />}
          {bill.id ? "Save changes" : "Save bill"}
        </Button>
      </div>
    </form>
  );
}
