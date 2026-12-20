import type { TenantDb } from "@/lib/db";
import type { TaxCategory } from "@/lib/taxForms";
import type { AccountType } from "@/lib/types";
import { CASH_ON_HAND_CODE, isRevenueCode, isWiseAccountCode } from "@/lib/accounts";
import { TOOL_REFERENCE_PREFIX } from "@/lib/ownEntries";
import { toolPrefix, type Slot } from "@/lib/tools/read";
import type { ToolDef, ToolKind } from "@/lib/tools/formats";

// Which account each part of an imported sale or payroll books to. A company's own
// account for it is used when there is one — a shop's "Sales Tax Payable", a
// restaurant's "Tips Payable" (lib/companyProfile.ts) — and one is added
// only for a part the file really has.

type Wanted = {
  type: AccountType;
  /** The account that is already this, by its name or code. */
  is: (a: { code: string; name: string }) => boolean;
  name: string;
  description: string;
  taxLine?: TaxCategory;
  /** The code to add it at, and the range to look in when that is taken. */
  code: number;
  to: number;
  /** Another slot's account does when there is none of its own, rather than adding one. */
  else?: Slot;
};

const named = (pattern: RegExp) => (a: { name: string }) => pattern.test(a.name);
/** By its code, or by the name it is added under when that code is taken or archived: the next import finds the one the last added. */
const coded = (code: string, name: string) => (a: { code: string; name: string }) => a.code === code || a.name.toLowerCase() === name.toLowerCase();

/**
 * What an entry's line says it is. The accounts an import uses are found again
 * by these (clearingAccountOf, lib/tools/deposits.ts), whatever they are
 * called or coded by then.
 */
export const LINE: Record<ToolKind, Partial<Record<Slot, string>>> = {
  sales: { clearing: "Payout due" },
  payroll: {
    clearing: "Net pay",
    wages: "Gross pay",
    tipsPaid: "Tips paid out",
    reimbursed: "Reimbursements",
    employerTaxes: "Employer taxes",
    benefits: "Employer benefits",
    taxesOwed: "Withheld and employer taxes",
    deductionsOwed: "Deductions and employer benefits",
  },
};

/** 1210–1299: current assets that aren't banks, clear of 1200 Treasury and of the codes a QuickBooks import hands out (1100–1199 banks, 1300 and up). */
const CLEARING = { code: 1210, to: 1299 };
/** 2230–2299 owed for pay, beside Payroll Taxes Payable and Payroll Deductions Payable. Clear of 2300 and up, Wise cards and feeds. */
const PAYROLL_CLEARING = { code: 2230, to: 2299 };

function wanted(tool: ToolDef): Record<Slot, Wanted> {
  return {
    clearing: {
      is: (a) => a.name.toLowerCase() === `${tool.name} clearing`.toLowerCase(),
      name: `${tool.name} Clearing`,
      ...(tool.kind === "sales"
        ? {
            type: "ASSET",
            description: `What ${tool.name} holds for the company: sales come in from its export, and its payouts to the bank take them out. What is left is on its way, or not imported yet.`,
            ...CLEARING,
          }
        : {
            type: "LIABILITY",
            description: `Net pay owed to employees: each ${tool.name} payroll adds it, and the withdrawals from the bank pay it. What is left hasn't left the bank yet.`,
            ...PAYROLL_CLEARING,
          }),
    },
    cash: {
      type: "ASSET",
      // Not by the code alone: it isn't reserved, and a company's own bank account can be at it.
      is: (a) => a.name.toLowerCase() === "cash on hand" || (a.code === CASH_ON_HAND_CODE && /\b(cash|till|drawer|register|safe)\b/i.test(a.name)),
      name: "Cash on Hand",
      description: "Notes and coins: the till and petty cash.",
      code: Number(CASH_ON_HAND_CODE),
      to: 1089,
    },
    sales: { type: "INCOME", is: coded("4000", "Sales"), name: "Sales", description: "What customers pay you.", taxLine: "sales", code: 4000, to: 4099 },
    shipping: { type: "INCOME", is: (a) => isRevenueCode(a.code) && /shipping|delivery/i.test(a.name), name: "Shipping Income", description: "", code: 4010, to: 4099, else: "sales" },
    returns: {
      type: "INCOME",
      is: (a) => isRevenueCode(a.code) && /refund|return|discount/i.test(a.name),
      name: "Returns & Discounts",
      description: "Refunds and discounts given. It runs negative: it takes away from sales.",
      taxLine: "returns",
      code: 4050,
      to: 4099,
    },
    tax: {
      type: "LIABILITY",
      is: named(/\bsales\b.*\btax/i),
      name: "Sales Tax Payable",
      description: "Sales tax collected from customers, owed to the state. Not income; paying it over isn't an expense.",
      code: 2100,
      to: 2199,
    },
    tips: {
      type: "LIABILITY",
      is: named(/\btips\b/i),
      name: "Tips Payable",
      description: "Tips collected for staff, until they are paid out. Not income.",
      code: 2110,
      to: 2199,
    },
    gift: {
      type: "LIABILITY",
      is: named(/\bgift ?(cards?|certificates?)\b/i),
      name: "Gift Cards Outstanding",
      description: "Gift cards sold and not spent yet. Income when one is used, not when it is sold.",
      code: 2120,
      to: 2199,
    },
    fees: { type: "EXPENSE", is: (a) => /\b(merchant|marketplace|(card|payment) processing)\b.*\bfees?\b/i.test(a.name) && !/payroll|loan/i.test(a.name), name: "Bank & Card Fees", description: "", code: 5900, to: 5900 },
    wages: { type: "EXPENSE", is: coded("5200", "Payroll"), name: "Payroll", description: "What employees earn, before anything is withheld.", taxLine: "wages", code: 5200, to: 5209 },
    // Tips paid through payroll come out of the tips owed. Without such an account they were never set aside, and are a wage.
    tipsPaid: { type: "LIABILITY", is: named(/\btips\b/i), name: "Tips Payable", description: "", code: 2110, to: 2199, else: "wages" },
    reimbursed: {
      type: "EXPENSE",
      is: named(/\breimbursements?\b/i),
      name: "Employee Reimbursements",
      description: "What employees spent for the company and got back with their pay.",
      taxLine: "other",
      code: 5230,
      to: 5239,
    },
    employerTaxes: {
      type: "EXPENSE",
      is: named(/\bpayroll tax/i),
      name: "Payroll Taxes",
      description: "The employer's share: Social Security, Medicare, federal and state unemployment.",
      taxLine: "taxes_licenses",
      code: 5220,
      to: 5229,
    },
    benefits: {
      type: "EXPENSE",
      is: named(/\bemployee benefits?\b/i),
      name: "Employee Benefits",
      description: "Health insurance and other benefits for employees.",
      taxLine: "employee_benefits",
      code: 6170,
      to: 6179,
    },
    taxesOwed: {
      type: "LIABILITY",
      is: named(/\bpayroll tax(es)?\b.*\b(payable|owed)\b|^payroll liabilities$/i),
      name: "Payroll Taxes Payable",
      description: "Taxes withheld from employees and the employer's share, until they are paid to the IRS and the state. Paying them isn't an expense.",
      code: 2210,
      to: 2219,
    },
    deductionsOwed: {
      type: "LIABILITY",
      is: named(/\bpayroll deductions?\b/i),
      name: "Payroll Deductions Payable",
      description: "Held back from pay for health insurance, a 401(k) and the like, with the employer's share, until it is paid over.",
      code: 2220,
      to: 2229,
    },
  };
}

export type SlotAccount = { slot: Slot; id: string | null; code: string; name: string; type: AccountType; description: string; taxLine: string | null };
type Existing = { id: string; code: string; name: string; type: string; isArchived: boolean };

/** The account this tool's entries already clear through, whatever it is called or coded by now. */
export async function clearingAccountOf(db: TenantDb, tool: ToolDef): Promise<{ id: string; code: string; name: string } | null> {
  const line = await db.journalLine.findFirst({
    where: {
      memo: LINE[tool.kind].clearing,
      account: { isArchived: false },
      journalEntry: { clientReference: { startsWith: toolPrefix(tool.id) } },
    },
    select: { account: { select: { id: true, code: true, name: true } } },
  });
  return line?.account ?? null;
}

/**
 * Which of `accountIds` a tool's imports clear through now. Money filed there
 * paid out sales, or pay, that the import has already counted.
 */
export async function clearingAmong(db: TenantDb, accountIds: string[]): Promise<Set<string>> {
  if (accountIds.length === 0) return new Set();
  const rows = await db.journalLine.groupBy({
    by: ["accountId"],
    where: {
      accountId: { in: [...new Set(accountIds)] },
      memo: { in: [LINE.sales.clearing!, LINE.payroll.clearing!] },
      journalEntry: { clientReference: { startsWith: TOOL_REFERENCE_PREFIX }, reversedBy: { is: null } },
    },
  });
  return new Set(rows.map((r) => r.accountId));
}

/**
 * The account for each slot a file needs: the company's own, or one to add
 * (`id` null). `intoId` is the person's pick of an account for what was sold,
 * or for the wages.
 */
export async function accountsFor(
  db: TenantDb,
  tool: ToolDef,
  slots: Slot[],
  intoId?: string | null
): Promise<{ ok: true; accounts: Map<Slot, SlotAccount> } | { ok: false; error: string }> {
  const all: Existing[] = await db.account.findMany({ select: { id: true, code: true, name: true, type: true, isArchived: true }, orderBy: { code: "asc" } });
  const taken = new Set(all.map((a) => a.code));
  const wants = wanted(tool);
  const out = new Map<Slot, SlotAccount>();
  const clearing = slots.includes("clearing") ? await clearingAccountOf(db, tool) : null;
  const main: Slot = tool.kind === "sales" ? "sales" : "wages";
  if (intoId && !all.some((a) => a.id === intoId && a.type === wants[main].type && !a.isArchived)) {
    return { ok: false, error: `The account picked for ${main} isn't ${main === "sales" ? "an income" : "an expense"} account on your chart. Pick another.` };
  }
  const use = (slot: Slot, a: Existing, taxLine: string | null = null) =>
    out.set(slot, { slot, id: a.id, code: a.code, name: a.name, type: a.type as AccountType, description: "", taxLine });

  // The accounts this tool's entries used before, so that a second import doesn't
  // split what is owed or paid over two. Told by what their lines say.
  const memos = tool.kind === "payroll" ? Object.entries(LINE.payroll) : [];
  const before = memos.length
    ? await db.journalLine.findMany({
        where: { memo: { in: memos.map(([, memo]) => memo) }, journalEntry: { clientReference: { startsWith: toolPrefix(tool.id) }, reversedBy: { is: null } } },
        select: { memo: true, accountId: true },
        distinct: ["memo", "accountId"],
      })
    : [];
  const likely = (slot: Slot, w: Wanted): Existing | undefined => {
    const open = all.filter((a) => a.type === w.type && !a.isArchived);
    const used = before.filter((l) => l.memo === LINE[tool.kind][slot]).map((l) => l.accountId);
    const fits = open.filter((a) => w.is(a));
    const same = fits.filter((a) => a.name.toLowerCase() === w.name.toLowerCase());
    const usual = (from: Existing[]) => from.find((a) => a.code === String(w.code));
    // By its name before its code: a chart renumbered can have anything at 5200.
    return open.find((a) => used.includes(a.id)) ?? usual(same) ?? same[0] ?? usual(fits) ?? fits[0];
  };

  let full: string | null = null;
  const find = (slot: Slot): void => {
    if (out.has(slot)) return;
    const w = wants[slot];
    const own =
      (slot === "clearing" && clearing && all.find((a) => a.id === clearing.id)) ||
      (slot === main && intoId && all.find((a) => a.id === intoId)) ||
      likely(slot, w) ||
      // Fees go to 5900, which every chart has, when no account is for them alone.
      (slot === "fees" && all.find((a) => a.code === "5900" && a.type === "EXPENSE" && !a.isArchived));
    if (own) return void use(slot, own);
    if (w.else) {
      find(w.else);
      const instead = out.get(w.else);
      return void (instead && out.set(slot, { ...instead, slot }));
    }
    let code = w.code;
    while (code <= w.to && (taken.has(String(code)) || isWiseAccountCode(String(code)))) code++;
    // A range that is full starts again from its hundred.
    if (code > w.to) for (code = Math.floor(w.code / 100) * 100 + 1; code < w.code && taken.has(String(code)); code++);
    if (taken.has(String(code))) return void (full ??= w.name);
    taken.add(String(code));
    out.set(slot, { slot, id: null, code: String(code), name: w.name, type: w.type, description: w.description, taxLine: w.taxLine ?? null });
  };
  for (const s of slots) find(s);
  if (full) return { ok: false, error: `There is no account code left to add ${full} at. Delete an account nothing uses, then import again.` };
  return { ok: true, accounts: out };
}
