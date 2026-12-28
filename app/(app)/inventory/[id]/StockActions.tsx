"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Archive, ArchiveRestore, CircleAlert, ClipboardCheck, PackageMinus, PackagePlus, Undo2 } from "lucide-react";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import ConfirmButton from "@/components/ConfirmButton";
import DatePicker from "@/components/DatePicker";
import { FormField } from "@/components/FormDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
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
  // What the button found wrong with one field: said beside it, and the field takes focus.
  const [problem, setProblem] = useState<{ field: "quantity" | "cost" | "from"; message: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (problem) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [problem]);

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (!o) return;
    setError(null);
    setProblem(null);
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
    setError(null);
    if (q === null) return setProblem({ field: "quantity", message: "Enter a quantity like 12 or 2.5." });
    const costCents = kind === "add" ? parseMoneyInput(cost) : 0;
    if (costCents === null) return setProblem({ field: "cost", message: "Enter what they cost altogether, like 1,234.50." });
    if (kind === "add" && filed === "elsewhere" && !from && costCents > 0) return setProblem({ field: "from", message: "Pick where the purchase was filed." });
    setProblem(null);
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
          ref={form}
          noValidate
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              label={words.quantity}
              required
              hint={kind !== "add" ? `${formatQuantity(item.quantityMilli)} in the books now.` : undefined}
              error={problem?.field === "quantity" ? problem.message : null}
            >
              {(a) => <Input {...a} inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} className="font-mono" autoComplete="off" />}
            </FormField>
            <Field>
              <FieldLabel htmlFor="move-date">On</FieldLabel>
              <DatePicker id="move-date" aria-label="On" value={date} onChange={setDate} className="w-full" />
            </Field>
          </div>
          {kind === "add" && (
            <>
              <FormField label="What they cost altogether" hint="Shipping to you counts too." error={problem?.field === "cost" ? problem.message : null}>
                {(a) => <Input {...a} inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" className="font-mono" autoComplete="off" />}
              </FormField>
              <fieldset className="space-y-2 text-sm">
                <legend className="mb-2 font-medium">Where was the purchase filed?</legend>
                <label className="flex items-center gap-2">
                  <input type="radio" name="filed" checked={filed === "elsewhere"} onChange={() => setFiled("elsewhere")} className="accent-foreground" />
                  To another account, which this moves onto Inventory
                </label>
                {filed === "elsewhere" && (
                  <AccountCombobox
                    id="move-from"
                    aria-label="Where the purchase was filed"
                    aria-invalid={problem?.field === "from" || undefined}
                    aria-describedby={problem?.field === "from" ? "move-from-error" : undefined}
                    accounts={accounts}
                    value={from}
                    onChange={setFrom}
                    groups={GROUPS}
                    className="w-full"
                  />
                )}
                {filed === "elsewhere" && problem?.field === "from" && <FieldError id="move-from-error">{problem.message}</FieldError>}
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
              {pending ? "Saving…" : words.button}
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
      // Which it was is the server's to say: something may have been written with the item since the page loaded.
      action={async () => {
        const r = await removeItem(id);
        return r.ok ? { ok: true as const, message: r.mode === "deleted" ? "Item deleted." : "Item archived." } : r;
      }}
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
  // Restored, the item gets its other buttons back and this one goes.
  const ref = useFocusFallback();
  return (
    <Button
      ref={ref}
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
