// What a sales or payroll tool's export can hold, and which tools there are.
// Pure and client-safe: the import screen reads its tools, its column roles
// and its guesses from here (no server imports).
import type { Preset } from "@/lib/tools/presets";
import { PRESETS } from "@/lib/tools/presets";

export type ToolKind = "sales" | "payroll";

/** What a column of a sales export is. */
export const SALES_ROLES = {
  date: { label: "Date", hint: "The day the customer paid.", money: false },
  id: { label: "Transaction or invoice number", hint: "Lets a row that changed since the last import be caught.", money: false },
  description: { label: "Description", hint: "A customer, an item or a note, for the entry's memo.", money: false },
  type: { label: "Type", hint: "Says a sale from a payout, a fee or a transfer.", money: false },
  status: { label: "Status", hint: "Says a paid row from a failed or pending one.", money: false },
  currency: { label: "Currency", hint: "Only US dollar rows can be imported.", money: false },
  gross: { label: "Sales", hint: "What was sold, before anything is taken off.", money: true },
  discounts: { label: "Discounts", hint: "", money: true },
  refunds: { label: "Refunds in the same row", hint: "A refund on a row of its own needs no column.", money: true },
  shipping: { label: "Shipping charged", hint: "", money: true },
  tax: { label: "Sales tax", hint: "Owed to the state, not income.", money: true },
  tips: { label: "Tips", hint: "Owed to staff, not income.", money: true },
  giftSold: { label: "Gift cards sold", hint: "Owed as goods until it is spent.", money: true },
  fees: { label: "Fees", hint: "What the tool kept.", money: true },
  cash: { label: "Taken in cash or by check", hint: "Never in the tool's payout.", money: true },
  giftUsed: { label: "Paid with a gift card", hint: "Never in the tool's payout.", money: true },
  net: { label: "Net or payout", hint: "What is left for you. Every row is checked against it.", money: true },
} as const;
export type SalesRole = keyof typeof SALES_ROLES;
export const SALES_ROLE_KEYS = Object.keys(SALES_ROLES) as SalesRole[];

/** What a column of a payroll report is. A row is one person's pay. */
export const PAYROLL_ROLES = {
  date: { label: "Pay date", hint: "The day people were paid, not the period worked.", money: false },
  employee: { label: "Employee", hint: "Only counted. No name is kept in the books.", money: false },
  gross: { label: "Gross pay", hint: "Wages before anything is taken off.", money: true },
  tips: { label: "Tips inside gross pay", hint: "Paid out of the tips you owe, not a wage.", money: true },
  reimbursements: { label: "Reimbursements", hint: "Paid on top of wages, for what they spent.", money: true },
  employeeTaxes: { label: "Taxes withheld", hint: "The employee's: federal, state, Social Security, Medicare.", money: true },
  deductions: { label: "Deductions", hint: "The employee's share of health, 401(k), garnishments.", money: true },
  net: { label: "Net pay", hint: "What reached the employee. Every row is checked against it.", money: true },
  employerTaxes: { label: "Employer taxes", hint: "Your share, on top of wages.", money: true },
  employerBenefits: { label: "Employer benefits", hint: "Your share of health, 401(k) match.", money: true },
  cost: { label: "Total cost to you", hint: "If the file has it, your taxes and benefits are checked against it.", money: true },
} as const;
export type PayrollRole = keyof typeof PAYROLL_ROLES;

/** Every role a file's column can have, whatever its kind. */
export type Role = SalesRole | PayrollRole;
export const ROLE_KEYS = [...new Set([...SALES_ROLE_KEYS, ...Object.keys(PAYROLL_ROLES)])] as Role[];

export function rolesOf(kind: ToolKind): Array<{ role: Role; label: string; hint: string; money: boolean }> {
  return Object.entries(kind === "sales" ? SALES_ROLES : PAYROLL_ROLES).map(([role, r]) => ({ role: role as Role, ...r }));
}

/** The columns each role is read from, by their place in the header row. Several are added up. */
export type Mapping = Partial<Record<Role, number[]>>;

/** What a row of one type is: "out" is left out (a payout, a hold, a transfer). */
export type Treatment = "sale" | "cash" | "gift" | "fee" | "out";
export const TREATMENTS: Record<Treatment, string> = {
  sale: "Sale or refund",
  cash: "Sale paid in cash or by check",
  gift: "Sale paid with a gift card",
  fee: "Fee or cost",
  out: "Leave out (payout, transfer, hold)",
};

export type ToolDef = {
  id: string;
  name: string;
  kind: ToolKind;
  /** Where to find the export. */
  where: string;
  /** How the bank writes this tool's payouts, or its payroll debits, as whole words (lib/categorize/normalize.ts → containsPhrase). */
  bank: string[];
  /** Days from a sale to the payout it is in, at least and at most; a payroll's withdrawal, before and after the pay day. Left out, the kind's own (lib/tools/deposits.ts). */
  lag?: { least: number; most: number };
  /** A balance that is spent from as well: a negative row that isn't a refund is a purchase. */
  wallet?: boolean;
};

// In the order the picker shows them. A tool with an entry in PRESETS has its
// export recognised by its headings; for the rest the columns are picked by
// hand, with a guess to start from.
/** Cards in a few working days, bank transfers in up to eight (HoneyBook's and Jobber's help pages). */
const INVOICED = { least: 1, most: 12 };
export const TOOLS = [
  { id: "square", name: "Square", kind: "sales", where: "Dashboard, Transactions, Export, Transactions CSV.", bank: ["square", "squareup", "sq"] },
  { id: "clover", name: "Clover", kind: "sales", where: "Dashboard, Transactions, Payments, Export.", bank: ["clover"] },
  { id: "toast", name: "Toast", kind: "sales", where: "Toast Web, Reports, Payments, then export; or PaymentDetails.csv from the nightly data export.", bank: ["toast", "toasttab", "toast inc"] },
  { id: "shopify", name: "Shopify", kind: "sales", where: "Settings, Payments, View payouts, View transactions, Export.", bank: ["shopify"], lag: { least: 2, most: 7 } },
  { id: "stripe", name: "Stripe", kind: "sales", where: "Reports, Balance, Balance change from activity, Download, Itemized.", bank: ["stripe"], lag: { least: 2, most: 7 } },
  { id: "paypal", name: "PayPal", kind: "sales", where: "Activity, Statements, Activity download, with “Balance affecting” transactions, as CSV.", bank: ["paypal"], lag: { least: 0, most: 14 }, wallet: true },
  { id: "venmo", name: "Venmo", kind: "sales", where: "Statements, pick the month, Download CSV.", bank: ["venmo"], lag: { least: 0, most: 14 }, wallet: true },
  { id: "amazon", name: "Amazon", kind: "sales", where: "Seller Central, Payments, Reports Repository, Date range report, Transaction.", bank: ["amazon", "amzn"], lag: { least: 14, most: 21 } },
  { id: "etsy", name: "Etsy", kind: "sales", where: "Shop Manager, Finances, Monthly statements, Download CSV.", bank: ["etsy"], lag: { least: 3, most: 10 } },
  { id: "jobber", name: "Jobber", kind: "sales", where: "Reports, Invoices, Export.", bank: ["jobber"], lag: INVOICED },
  { id: "housecall", name: "Housecall Pro", kind: "sales", where: "Any report of payments or paid invoices, exported.", bank: ["housecall", "housecallpro", "hcp"], lag: INVOICED },
  { id: "servicetitan", name: "ServiceTitan", kind: "sales", where: "Any report of payments or paid invoices, exported.", bank: ["servicetitan"], lag: INVOICED },
  { id: "freshbooks", name: "FreshBooks", kind: "sales", where: "Reports, Invoice Details, Export; or the Invoices page's own export.", bank: ["freshbooks"], lag: INVOICED },
  { id: "honeybook", name: "HoneyBook", kind: "sales", where: "Any report of payments, exported.", bank: ["honeybook"], lag: INVOICED },
  { id: "gusto", name: "Gusto", kind: "payroll", where: "Reports, Payroll journal, as CSV.", bank: ["gusto"] },
  { id: "adp", name: "ADP", kind: "payroll", where: "A payroll register or summary with a row for each employee, as CSV or Excel.", bank: ["adp"] },
  { id: "paychex", name: "Paychex", kind: "payroll", where: "A payroll register or journal with a row for each employee, as CSV or Excel.", bank: ["paychex"] },
  { id: "onpay", name: "OnPay", kind: "payroll", where: "A payroll register with a row for each employee, as CSV or Excel.", bank: ["onpay"] },
] as const satisfies readonly ToolDef[];

export function toolOf(id: unknown): ToolDef | null {
  return TOOLS.find((t) => t.id === id) ?? null;
}

/** A heading as it is compared: lower case, words only. "Pre-tax total ($)" is "pre tax total". */
export function headingKey(heading: string): string {
  return heading.toLowerCase().normalize("NFKC").replace(/[^a-z0-9]+/g, " ").trim();
}

// What a column is likely to be, by its heading, most telling first. A guess
// to start from: the screen shows every one and any can be changed.
const SALES_GUESSES: Partial<Record<SalesRole, string[]>> = {
  date: [
    "payment date", "paid date", "date paid", "transaction date", "marked paid date", "paid on", "created utc", "created",
    "date time", "datetime", "date", "order date", "invoice date", "date issued",
  ],
  id: [
    "transaction id", "balance transaction id", "payment id", "invoice", "invoice number", "invoice id", "order id", "order number",
    "order", "reference", "id",
  ],
  description: ["description", "customer name", "client name", "customer", "client", "name", "title", "note", "project", "project name", "job"],
  type: ["type", "transaction type", "reporting category", "event type", "tender", "payment method", "payment type"],
  status: ["status", "payment status", "invoice status", "transaction status", "result"],
  currency: ["currency", "currency code"],
  gross: ["gross sales", "gross", "subtotal", "sub total", "pre tax total", "line subtotal", "gross amount", "amount", "payment amount", "amount paid", "sales", "total"],
  discounts: ["discounts", "discount", "discount amount"],
  refunds: ["refund amount", "refunded amount", "refunds", "partial refunds"],
  shipping: ["shipping", "shipping amount", "shipping and handling amount", "shipping charged", "delivery"],
  tax: ["sales tax", "tax", "tax amount", "taxes", "total tax"],
  tips: ["tip", "tips", "tip amount", "gratuity"],
  giftSold: ["gift card sales", "gift cards sold"],
  fees: ["fee", "fees", "processing fee", "processing fees", "transaction fee", "transaction fees", "service fee", "merchant fee"],
  net: ["net total", "net", "net amount", "net payout", "payout amount", "net deposit", "amount received", "total", "invoice total", "line total"],
};

const PAYROLL_GUESSES: Partial<Record<PayrollRole, string[]>> = {
  date: ["pay day", "pay date", "check date", "payment date", "paid date", "payday", "date paid", "date"],
  employee: ["employee", "employee name", "name", "payee", "payee name", "worker", "last name", "employee id"],
  gross: ["gross pay", "gross earnings", "gross wages", "gross", "total gross", "total gross pay", "total earnings", "earnings"],
  tips: ["paycheck tips", "tips", "charged tips", "credit card tips"],
  reimbursements: ["reimbursements", "reimbursement", "expense reimbursement", "total reimbursements"],
  employeeTaxes: ["employee taxes", "taxes withheld", "total employee taxes", "employee tax", "withholdings", "total taxes withheld", "total taxes", "taxes"],
  deductions: ["employee deductions", "deductions", "total deductions", "total employee deductions", "voluntary deductions"],
  net: ["check amount", "net pay", "net", "total net pay", "net amount", "take home"],
  employerTaxes: ["employer taxes", "total employer taxes", "employer tax", "company taxes", "total employer tax"],
  employerBenefits: ["employer contributions", "employer benefits", "company contributions", "total employer contributions", "employer deductions"],
  cost: ["employer cost", "total employer cost", "total cost", "company cost", "total payroll cost"],
};

/** The columns a heading row seems to hold. Money roles are never given the same column twice. */
export function guessColumns(headings: string[], kind: ToolKind = "sales"): Mapping {
  const keys = headings.map(headingKey);
  const used = new Set<number>();
  const mapping: Mapping = {};
  const guesses: Partial<Record<Role, string[]>> = kind === "sales" ? SALES_GUESSES : PAYROLL_GUESSES;
  for (const { role } of rolesOf(kind)) {
    for (const name of guesses[role] ?? []) {
      const at = keys.findIndex((k, i) => k === name && !used.has(i));
      if (at < 0) continue;
      used.add(at);
      mapping[role] = [at];
      break;
    }
  }
  return mapping;
}

/** The preset a heading row matches for one tool: every heading it needs is there. */
export function presetFor(toolId: string, headings: string[]): Preset | null {
  const have = new Set(headings.map(headingKey));
  return (PRESETS[toolId] ?? []).find((p) => p.needs.every((n) => have.has(headingKey(n)))) ?? null;
}

/** The tool whose known export these headings are, whichever was picked. */
export function recognise(headings: string[]): ToolDef | null {
  return TOOLS.find((t) => presetFor(t.id, headings)) ?? null;
}

/** A preset's columns found in a heading row. One the file doesn't have is left out. */
export function presetColumns(preset: Preset, headings: string[]): Mapping {
  const keys = headings.map(headingKey);
  const mapping: Mapping = {};
  for (const [role, names] of Object.entries(preset.columns) as Array<[Role, string[]]>) {
    const at = names.map((n) => keys.indexOf(headingKey(n))).filter((i) => i >= 0);
    // Amounts add up and a name can be in two. A date is the first of its headings the file has.
    if (at.length) mapping[role] = role === "date" ? at.slice(0, 1) : at;
  }
  return mapping;
}

/** Whether a tool's own export is recognised, or its columns are picked by hand. */
export function hasPreset(toolId: string): boolean {
  return (PRESETS[toolId] ?? []).length > 0;
}

const FEE = /\bfees?\b|advertis|marketing|postage|shipping label|network cost/;
// A payout by name, or money moved to a bank. "Bank transfer" or "Deposit" on
// its own is as likely how a customer paid, so those are asked about.
const OUT = /payout|withdraw|transfer (to|out)\b|(standard|instant) transfer|deposit to\b|\bhold\b|\breleased?\b|\bfunding\b|reserve|authori[sz]ation|conversion|top ?up|disbursement|\bdebt\b/;
const EITHER = /transfer|deposit|\bwire\b/;
const CASH = /^(cash|check|cheque|checks)$/;
const GIFT = /^(gift ?card|store credit)s?$/;
/** "Failed payment": no money came. "Refund failure" is money that did come back. */
const NOT_MADE = /^(?!.*(refund|dispute|chargeback)).*(fail|declin|denied|void|cancel|unpaid)/;
const SALE = /sale|charge|payment|refund|order|checkout|invoice|purchase|donation|dispute|return|reversal|credit card|debit card|credit|debit|card|visa|amex|american express|discover|\bach\b/;

/**
 * What rows of this type are, from the word alone; null when it doesn't say,
 * and the person is asked. A payout word wins over the rest ("Payout fee"
 * apart): counting a payout as a sale is the mistake that matters.
 */
export function guessTreatment(value: string): Treatment | null {
  const v = headingKey(value);
  if (!v) return null;
  if (FEE.test(v)) return "fee";
  if (OUT.test(v)) return "out";
  if (EITHER.test(v)) return null;
  if (CASH.test(v)) return "cash";
  if (GIFT.test(v)) return "gift";
  if (NOT_MADE.test(v)) return null;
  return SALE.test(v) ? "sale" : null;
}

const COUNTS = /^(complete|completed|success|succeeded|successful|captured|paid|paid in full|settled|closed|approved|processed|posted|deposited|cleared)$/;
const DOESNT = /pending|fail|declin|denied|void|cancel|expired|draft|unpaid|await|past due|overdue|^sent$|viewed|outstanding|^open$|^authori[sz]ed$|in progress|processing|^partial(ly paid)?$|uncollect|bad debt|error/;

/** Whether a row with this status is money received: null when the word doesn't say. A blank one does count. */
export function guessStatus(value: string, refundsShown = true): "in" | "out" | null {
  const v = headingKey(value);
  if (!v || COUNTS.test(v)) return "in";
  // A sale given back: it counts when the file shows the refund too.
  if (/refunded/.test(v)) return refundsShown ? "in" : null;
  return DOESNT.test(v) ? "out" : null;
}

/** A row that gives money back, where a negative amount alone could be money spent (a PayPal or Venmo balance pays for things too). */
export const GIVES_BACK = /refund|revers|return|chargeback|dispute|claim/i;
/** Money given back that came back after all: positive, and rightly so. */
export const COMES_BACK = /revers|fail|won\b|cancel/i;
