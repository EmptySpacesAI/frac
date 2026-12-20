"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Archive, ArchiveRestore, CircleAlert, ClipboardCheck, PackageMinus, PackagePlus, Undo2 } from "lucide-react";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import ConfirmButton from "@/components/ConfirmButton";
import DatePicker from "@/components/DatePicker";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { formatQuantity, parseQuantity } from "@/lib/documentMath";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { addStock, countStock, recordSale, removeItem, restoreItem, undoMovement } from "../actions";

type Kind = "add" | "sell" | "count";

const WORDS = {
  add: {
    button: "Add stock", icon: PackagePlus, quantity: "How many came in",
    about: "For goods that came in without a bill here. If you have the bill, add it under Bills with this item on its line, and the stock comes in with it.",
  },
  sell: {
    button: "Record a sale", icon: PackageMinus, quantity: "How many were sold",
    about: "For goods sold with no invoice here. Their cost is booked to cost of goods sold. The money isn't: it is in your books when the deposit is.",
  },
  count: {
    button: "Count", icon: ClipboardCheck, quantity: "How many are there",
    about: "Sets the stock to what you counted. What is missing, or found, is booked to cost of goods sold at the average cost.",
  },
} as const;

const GROUPS = [
  { type: "EXPENSE" as const, label: "Expenses" },
  { type: "ASSET" as const, label: "Assets" },
  { type: "LIABILITY" as const, label: "Liabilities" },
  { type: "EQUITY" as const, label: "Equity" },
];

export function MoveButton({ kind, item, today, accounts }: { kind: Kind; item: { id: string; name: string; quantityMilli: number }; today: string; accounts: AccountOption[] }) {
  const words = WORDS[kind];
  const Icon = words.icon;
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState(today);
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState("");
  const [filed, setFiled] = useState<"inventory" | "elsewhere">("elsewhere");
  const [from, setFrom] = useState("");
  const [note, setNote] = useState("");
  const reference = useRef<string | null>(null);

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (!o) return;
    setError(null);
    setDate(today);
    setQuantity("");
    setCost("");
    setFiled("elsewhere");
    setFrom("");
    setNote("");
    reference.current = null;
  }

  function submit() {
    if (pending) return;
    const q = kind === "count" && /^0+(\.0+)?$/.test(quantity.trim()) ? 0 : parseQuantity(quantity);
    if (q === null) return setError("Enter a quantity like 12 or 2.5.");
    const costCents = kind === "add" ? parseMoneyInput(cost) : 0;
    if (costCents === null) return setError("Enter what they cost altogether, like 1,234.50.");
    if (kind === "add" && filed === "elsewhere" && !from && costCents > 0) return setError("Pick where the purchase was filed.");
    setError(null);
    reference.current ??= crypto.randomUUID();
    const base = { itemId: item.id, date, note: note || null, clientReference: reference.current };
    start(async () => {
      const done = await runAction(
        async () => {
          if (kind === "add") {
            const r = await addStock({ ...base, quantityMilli: q, costCents, fromAccountId: filed === "elsewhere" && from ? from : null });
            return r.ok ? { ok: true as const, said: `${formatQuantity(q)} added` } : r;
          }
          if (kind === "sell") {
            const r = await recordSale({ ...base, quantityMilli: q });
            return r.ok ? { ok: true as const, said: `Sold, at a cost of ${formatUSD(r.costCents)}` } : r;
          }
          const r = await countStock({ ...base, countedMilli: q });
          if (!r.ok) return r;
          const d = r.differenceMilli;
          return { ok: true as const, said: d === 0 ? "That is what the books have. Nothing changed." : `${formatQuantity(Math.abs(d))} ${d < 0 ? "fewer" : "more"} than the books had` };
        },
        { quiet: true }
      );
      if (!done.ok) return setError(done.error);
      setOpen(false);
      toast.success(done.said);
    });
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        <Button type="button" variant={kind === "add" ? "default" : "outline"}>
          <Icon />
          {words.button}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{words.button}: {item.name}</DialogTitle>
          <DialogDescription>{words.about}</DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="move-quantity">{words.quantity}</FieldLabel>
              <Input id="move-quantity" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} className="font-mono" autoComplete="off" required />
              {kind !== "add" && <FieldDescription>{formatQuantity(item.quantityMilli)} in the books now.</FieldDescription>}
            </Field>
            <Field>
              <FieldLabel htmlFor="move-date">On</FieldLabel>
              <DatePicker id="move-date" aria-label="On" value={date} onChange={setDate} className="w-full" />
            </Field>
          </div>
          {kind === "add" && (
            <>
              <Field>
                <FieldLabel htmlFor="move-cost">What they cost altogether</FieldLabel>
                <Input id="move-cost" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" className="font-mono" autoComplete="off" />
                <FieldDescription>Shipping to you counts too.</FieldDescription>
              </Field>
              <fieldset className="space-y-2 text-sm">
                <legend className="mb-2 font-medium">Where was the purchase filed?</legend>
                <label className="flex items-center gap-2">
                  <input type="radio" name="filed" checked={filed === "elsewhere"} onChange={() => setFiled("elsewhere")} className="accent-foreground" />
                  To another account, which this moves onto Inventory
                </label>
                {filed === "elsewhere" && (
                  <AccountCombobox id="move-from" aria-label="Where the purchase was filed" accounts={accounts} value={from} onChange={setFrom} groups={GROUPS} className="w-full" />
                )}
                <label className="flex items-center gap-2">
                  <input type="radio" name="filed" checked={filed === "inventory"} onChange={() => setFiled("inventory")} className="accent-foreground" />
                  To Inventory already, so there is nothing to book
                </label>
              </fieldset>
            </>
          )}
          <Field>
            <FieldLabel htmlFor="move-note">Note</FieldLabel>
            <Input id="move-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} autoComplete="off" placeholder="Optional" />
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
              {words.button}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function UndoButton({ id, what, closed }: { id: string; what: string; closed: boolean }) {
  return (
    <ConfirmButton
      action={() => undoMovement(id)}
      confirm={{
        title: "Undo this?",
        description: closed ? "It is dated in a closed period, so the goods go back today, and so does the entry it booked." : "It is taken out, and so is the entry it booked.",
        yes: "Undo it", destructive: true,
      }}
      variant="ghost"
      size="icon-sm"
      aria-label={`Undo: ${what}`}
      done="Undone."
    >
      <Undo2 />
    </ConfirmButton>
  );
}

export function RemoveItemButton({ id, unused }: { id: string; unused: boolean }) {
  const router = useRouter();
  return (
    <ConfirmButton
      action={() => removeItem(id)}
      confirm={{
        title: unused ? "Delete this item?" : "Archive this item?",
        description: unused ? "Nothing was ever moved or written with it." : "It leaves the invoice and bill forms. Its history stays.",
        yes: unused ? "Delete" : "Archive", destructive: true,
      }}
      variant="outline"
      done={unused ? "Item deleted." : "Item archived."}
      onDone={() => router.push("/inventory")}
    >
      <Archive />
      {unused ? "Delete" : "Archive"}
    </ConfirmButton>
  );
}

export function RestoreItemButton({ id }: { id: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      type="button"
      variant="outline"
      aria-disabled={pending}
      onClick={() =>
        !pending &&
        start(async () => {
          const r = await runAction(() => restoreItem(id));
          if (r.ok) toast.success("Item restored.");
        })
      }
    >
      {pending ? <Spinner /> : <ArchiveRestore />}
      Restore
    </Button>
  );
}
