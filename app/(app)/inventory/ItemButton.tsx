"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { FormField } from "@/components/FormDialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { dollarsInput, parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { saveItem } from "./actions";

type Item = { id: string; name: string; sku: string | null; unitPriceCents: number };

/** Adds an item, or changes one's name, SKU and price. */
export default function ItemButton({ workspaceId, item }: { workspaceId: string; item?: Item }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // What Save found wrong with one field: said beside it, and the field takes focus.
  const [problem, setProblem] = useState<{ field: "name" | "price"; message: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (problem) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [problem]);
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [price, setPrice] = useState("");
  const reference = useRef<string | null>(null);

  function change(o: boolean) {
    if (pending) return;
    setOpen(o);
    if (!o) return;
    setError(null);
    setProblem(null);
    setName(item?.name ?? "");
    setSku(item?.sku ?? "");
    setPrice(item ? dollarsInput(item.unitPriceCents) : "");
    reference.current = null;
  }

  function submit() {
    if (pending) return;
    setError(null);
    if (!name.trim()) return setProblem({ field: "name", message: "Give the item a name." });
    const unitPriceCents = price.trim() ? parseMoneyInput(price) : 0;
    if (unitPriceCents === null) return setProblem({ field: "price", message: "Enter a price like 1,234.50." });
    setProblem(null);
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
          ref={form}
          noValidate
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <FormField label="Name" required error={problem?.field === "name" ? problem.message : null}>
            {(a) => <Input {...a} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="off" placeholder="Soy candle, 8 oz" />}
          </FormField>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="SKU">
              {(a) => <Input {...a} value={sku} onChange={(e) => setSku(e.target.value)} maxLength={60} autoComplete="off" placeholder="Optional" />}
            </FormField>
            <FormField label="Sells for" hint="What an invoice line starts from." error={problem?.field === "price" ? problem.message : null}>
              {(a) => <Input {...a} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" className="font-mono" autoComplete="off" />}
            </FormField>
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
              {pending ? (item ? "Saving…" : "Adding…") : item ? "Save" : "Add item"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
