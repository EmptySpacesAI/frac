import Link from "next/link";
import type { Basis } from "@/lib/accrual";
import { cn } from "@/lib/utils";

/** "Cash" | "Accrual" on a statement, as links: the basis lives in the URL with the dates. `params` are the page's other choices. */
export default function BasisSwitch({ basis, path, params }: { basis: Basis; path: string; params: Record<string, string> }) {
  const item = (label: string, to: Basis) => {
    const q = new URLSearchParams(params);
    if (to === "accrual") q.set("basis", to);
    return (
      <Link
        href={`${path}?${q}`}
        aria-current={basis === to ? "page" : undefined}
        className={cn("px-2.5 py-1 text-sm transition-colors", basis === to ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground")}
      >
        {label}
      </Link>
    );
  };
  return (
    <nav aria-label="Basis" className="flex border">
      {item("Cash", "cash")}
      {item("Accrual", "accrual")}
    </nav>
  );
}

/** What an accrual statement is made of, under its intro. */
export function AccrualNote({ basis }: { basis: Basis }) {
  if (basis === "cash") return null;
  return (
    <span className="mt-1 block">
      Worked out from your invoices and bills: match the payments to them, or a deposit counts as income beside the invoice
      it paid. The books stay cash, and so do Year-end and taxes.
    </span>
  );
}
