import Link from "next/link";
import { cn } from "@/lib/utils";

/** The pages under one sidebar item, as links: the list, what is owed, who is on it. */
export default function SubNav({ label, items, current }: { label: string; items: Array<{ href: string; label: string }>; current: string }) {
  return (
    <nav aria-label={label} className="mb-6 flex w-fit max-w-full overflow-x-auto border">
      {items.map((i) => (
        <Link
          key={i.href}
          href={i.href}
          aria-current={i.href === current ? "page" : undefined}
          className={cn(
            "px-3 py-1.5 text-sm whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            i.href === current ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

export const BILL_PAGES = [
  { href: "/bills", label: "Bills" },
  { href: "/bills/owed", label: "What you owe" },
];

export const INVOICE_PAGES = [
  { href: "/invoices", label: "Invoices" },
  { href: "/invoices/owed", label: "Who owes you" },
  { href: "/invoices/customers", label: "Customers" },
];
