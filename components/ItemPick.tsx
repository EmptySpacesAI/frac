"use client";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatQuantity } from "@/lib/documentMath";
import type { ItemChoice } from "@/lib/inventory";

const NONE = "none";

/** "Is this line something you stock?", on an invoice's line or a bill's. Nothing at all until the company has an item. */
export default function ItemPick({ items, value, onPick, label, what, children }: { items: ItemChoice[]; value: string; onPick: (item: ItemChoice | null) => void; label: string; what: "From stock" | "Into stock"; children?: React.ReactNode }) {
  if (items.length === 0) return null;
  const item = items.find((i) => i.id === value);
  return (
    <div className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
      <span aria-hidden>{what}</span>
      <Select value={value || NONE} onValueChange={(v) => v && onPick(v === NONE ? null : (items.find((i) => i.id === v) ?? null))}>
        <SelectTrigger size="sm" aria-label={label} className="max-w-56 min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>Not an item</SelectItem>
          {items.map((i) => (
            <SelectItem key={i.id} value={i.id}>{i.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {item && <span>{formatQuantity(item.quantityMilli)} in stock</span>}
      {children}
    </div>
  );
}
