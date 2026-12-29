import {
  ArrowLeftRight,
  Blocks,
  BookText,
  Bot,
  CalendarCheck,
  ClipboardCheck,
  Boxes,
  Building2,
  FileText,
  ReceiptText,
  Hourglass,
  IdCard,
  LayoutDashboard,
  ListTree,
  MessageCircleQuestion,
  Scale,
  Settings,
  Sigma,
  ListChecks,
  Tags,
  TrendingUp,
  Users,
  Waves,
  Rows3,
  Landmark,
  Target,
  type LucideIcon,
  History,
  FileDown,
  Truck,
  Car,
  Camera,
  House,
  Repeat,
} from "lucide-react";

// `keywords` are the other words someone types for a page in the ⌘K palette
// (components/CommandPalette.tsx), which takes its pages from here so it can
// never offer one the sidebar doesn't have.
export type NavItem = { href: string; label: string; icon: LucideIcon; keywords?: string[] };

const NAV: Array<{ label?: string; items: NavItem[] }> = [
  {
    // Where the work is done: what the banks sent, what was written by hand,
    // and the accounts both are booked to.
    items: [
      { href: "/", label: "Overview", icon: LayoutDashboard, keywords: ["home", "dashboard"] },
      {
        href: "/transactions",
        label: "Transactions",
        icon: ArrowLeftRight,
        keywords: ["bank", "feed", "categorise", "categorize", "uncategorised", "spend"],
      },
      {
        href: "/receipts",
        label: "Receipts",
        icon: Camera,
        keywords: ["photo", "camera", "scan", "paperwork", "attach", "upload"],
      },
      {
        href: "/journal",
        label: "Journal",
        icon: BookText,
        keywords: ["entries", "journal entry", "debits", "credits"],
      },
      {
        href: "/recurring",
        label: "Recurring",
        icon: Repeat,
        keywords: ["repeat", "every month", "schedule", "rent", "subscription", "template", "memorized"],
      },
      { href: "/accounts", label: "Chart of accounts", icon: ListTree, keywords: ["coa", "accounts"] },
      {
        href: "/imports",
        label: "Imports",
        icon: FileDown,
        keywords: ["square", "stripe", "shopify", "paypal", "clover", "toast", "etsy", "amazon", "venmo", "gusto", "adp", "paychex", "payroll", "sales", "csv", "upload"],
      },
      {
        href: "/reconcile",
        label: "Reconcile",
        icon: ClipboardCheck,
        keywords: ["bank statement", "card statement", "reconciliation", "tick", "balance", "match"],
      },
    ],
  },
  {
    label: "Sales & bills",
    items: [
      {
        href: "/invoices",
        label: "Invoices",
        icon: FileText,
        keywords: ["bill a customer", "customers", "receivable", "ar", "who owes you", "owed", "payment link"],
      },
      {
        href: "/bills",
        label: "Bills",
        icon: ReceiptText,
        keywords: ["vendors", "payable", "ap", "what you owe", "owe", "due"],
      },
      {
        href: "/inventory",
        label: "Inventory",
        icon: Boxes,
        keywords: ["stock", "items", "products", "sku", "cost of goods sold", "cogs"],
      },
    ],
  },
  {
    // What the company owes, owns and can deduct: registers a person keeps,
    // which book to the ledger or work out a figure for the tax return.
    label: "Loans & deductions",
    items: [
      {
        href: "/loans",
        label: "Loans",
        icon: Landmark,
        keywords: ["loan", "mortgage", "principal", "interest", "amortization", "debt", "lender"],
      },
      {
        href: "/assets",
        label: "Assets",
        icon: Truck,
        keywords: ["equipment", "vehicle", "depreciation", "fixed assets", "van", "computer", "sold", "disposal"],
      },
      {
        href: "/mileage",
        label: "Mileage",
        icon: Car,
        keywords: ["miles", "car", "driving", "trips", "standard rate", "vehicle"],
      },
      {
        href: "/home-office",
        label: "Home office",
        icon: House,
        keywords: ["deduction", "8829", "square feet", "rent", "working from home", "schedule c"],
      },
    ],
  },
  {
    // The statements first, then the two views underneath them, then the
    // handoff to whoever files the return.
    label: "Reports",
    items: [
      {
        href: "/reports/pnl",
        label: "Profit & loss",
        icon: TrendingUp,
        keywords: ["pnl", "p&l", "income statement", "revenue", "expenses"],
      },
      {
        href: "/reports/balance-sheet",
        label: "Balance sheet",
        icon: Scale,
        keywords: ["assets", "liabilities", "equity"],
      },
      { href: "/reports/cash-flow", label: "Cash flow", icon: Waves, keywords: ["cash"] },
      {
        href: "/reports/budget",
        label: "Budget",
        icon: Target,
        keywords: ["plan", "budget vs actual", "forecast", "spending limit", "variance"],
      },
      { href: "/reports/runway", label: "Runway", icon: Hourglass, keywords: ["burn", "months left"] },
      { href: "/reports/trial-balance", label: "Trial balance", icon: Sigma, keywords: ["tb"] },
      { href: "/reports/general-ledger", label: "General ledger", icon: Rows3, keywords: ["gl", "ledger"] },
      {
        href: "/reports/tax",
        label: "Tax report",
        icon: Landmark,
        keywords: ["schedule c", "1120", "1065", "irs", "deductions", "tax form", "return"],
      },
      {
        href: "/reports/1099",
        label: "1099s",
        icon: IdCard,
        keywords: ["contractors", "1099-nec", "w-9", "freelancers", "subcontractors", "iris"],
      },
      {
        href: "/reports/year-end",
        label: "Year-end",
        icon: CalendarCheck,
        keywords: ["close the books", "lock", "tax", "accountant"],
      },
    ],
  },
];

// The chat about the books. Not in NAV: it is there only where the server has a
// key and an owner has turned AI on (navFor).
const ASK: NavItem = {
  href: "/ask",
  label: "Ask",
  icon: MessageCircleQuestion,
  keywords: ["ai", "chat", "question", "claude", "assistant"],
};

// Every company at once. Not in NAV: it is there only for someone in two or
// more (navFor), and first, being above any one company.
const CLIENTS: NavItem = {
  href: "/clients",
  label: "Clients",
  icon: Building2,
  keywords: ["companies", "switch company", "all companies", "practice", "accountant"],
};

/** Which of the pages not everyone has are theirs. */
export type NavExtras = {
  /** There is a chat to ask: AI is on here. */
  asks: boolean;
  /** They belong to two or more companies. */
  clients: boolean;
};

/** The groups above Settings: Clients first, and Ask under Overview, for whoever has them. */
export function navFor({ asks, clients }: NavExtras): typeof NAV {
  const [{ items: [overview, ...rest] }, ...groups] = NAV;
  return [{ items: [...(clients ? [CLIENTS] : []), overview, ...(asks ? [ASK] : []), ...rest] }, ...groups];
}

// The Settings group, pinned to the bottom of the sidebar: what the books are
// wired to, rather than the books themselves. General sits under these, but it
// is a dialog opened in place (components/SettingsDialog.tsx), not a page.
export const NAV_FOOTER: NavItem[] = [
  {
    href: "/integrations",
    label: "Integrations",
    icon: Blocks,
    keywords: ["banks", "cards", "brex", "ramp", "mercury", "meow", "wise", "simplefin", "connect", "sync"],
  },
  {
    href: "/rules",
    label: "Rules",
    // Not Sparkles: that's every product's AI glyph, and rules are plain
    // matching a person taught (A6-33).
    icon: ListChecks,
    keywords: ["categorisation", "categorization", "learned"],
  },
  {
    href: "/classes",
    label: "Classes & tags",
    icon: Tags,
    keywords: ["class", "location", "department", "project", "label", "tag"],
  },
  { href: "/team", label: "Team", icon: Users, keywords: ["users", "members", "invite", "people"] },
  {
    href: "/activity",
    label: "Activity",
    icon: History,
    keywords: ["audit", "log", "history", "who changed", "changes"],
  },
  {
    href: "/mcp",
    label: "MCP",
    icon: Bot,
    keywords: ["ai", "claude", "chatgpt", "cursor", "assistant", "api", "token", "connector"],
  },
];

// The last item in the Settings group. A dialog, not a page
// (components/SettingsDialog.tsx), so it has no href.
export const GENERAL = {
  label: "General",
  icon: Settings,
  keywords: ["settings", "company name", "rename", "theme", "dark mode", "light mode", "appearance"],
};

// Pages reached from somewhere other than the sidebar, for the header label.
const OTHER_PAGES: Array<{ href: string; label: string }> = [
  { href: "/companies/new", label: "New company" },
];

const ALL_PAGES = [...NAV.flatMap((g) => g.items), ...NAV_FOOTER, ...OTHER_PAGES, ASK, CLIENTS];

function matches(href: string, pathname: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(href + "/");
}

/**
 * The page a pathname belongs to: the most specific one that matches, so a
 * page nested under another lights only itself.
 */
export function currentNavItem(pathname: string): { href: string; label: string } | undefined {
  return ALL_PAGES.filter((p) => matches(p.href, pathname)).sort(
    (a, b) => b.href.length - a.href.length
  )[0];
}
