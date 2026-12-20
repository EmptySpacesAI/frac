"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { saveItem } from "./actions";

type Item = { id: string; name: string; sku: string | null; unitPriceCents: number };

/** Adds an item, or changes one's name, SKU and price. */
export default function ItemButton({ workspaceId, item }: { workspaceId: string; item?: Item }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [price, setPrice] = useState("");
  const reference = useRef<string | null>(null);

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (!o) return;
    setError(null);
    setName(item?.name ?? "");
    setSku(item?.sku ?? "");
    setPrice(item ? (item.unitPriceCents / 100).toFixed(2) : "");
    reference.current = null;
  }

  function submit() {
    if (pending) return;
    const unitPriceCents = price.trim() ? parseMoneyInput(price) : 0;
    if (unitPriceCents === null) return setError("Enter a price like 1,234.50.");
    setError(null);
    if (!item) reference.current ??= crypto.randomUUID();
    start(async () => {
      const r = await runAction(() => saveItem({ workspaceId, id: item?.id, name, sku: sku || null, unitPriceCents, clientReference: reference.current ?? undefined }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success(item ? "Item saved" : "Item added");
      if (!item) router.push(`/inventory/${r.id}`);
    });
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        <Button type="button" variant={item ? "outline" : "default"}>
          {item ? <Pencil /> : <Plus />}
          {item ? "Change" : "Add an item"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{item ? "Change an item" : "Add an item"}</DialogTitle>
          <DialogDescription>{item ? "Invoices already written keep the price they have." : "Something you buy to sell. What you have of it comes next."}</DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Field>
            <FieldLabel htmlFor="item-name">Name</FieldLabel>
            <Input id="item-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required autoComplete="off" placeholder="Soy candle, 8 oz" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="item-sku">SKU</FieldLabel>
              <Input id="item-sku" value={sku} onChange={(e) => setSku(e.target.value)} maxLength={60} autoComplete="off" placeholder="Optional" />
            </Field>
            <Field>
              <FieldLabel htmlFor="item-price">Sells for</FieldLabel>
              <Input id="item-price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" className="font-mono" autoComplete="off" />
              <FieldDescription>What an invoice line starts from.</FieldDescription>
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
              {item ? "Save" : "Add item"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
