import type { TenantDb } from "@/lib/db";
import { windowedBalances } from "@/lib/balances";
import { taxFormOf } from "@/lib/companyProfile";
import type { ReportRow } from "@/lib/reports";
import { isTaxCategory, TAX_CATEGORIES, TAX_FORMS, taxLineOn, type TaxCategory, type TaxForm } from "@/lib/taxForms";
import { profileOf } from "@/lib/workspaces";

// A year's income and expense by the line each account goes on, on the
// company's own federal form (lib/taxForms.ts). It is the books sorted for the
// person who prepares the return, not the return: nothing is adjusted — the
// meals limit is said, never applied — and what has no line is listed on its
// own rather than dropped, so the report adds up to the P&L's net income.

export type TaxCategoryTotal = {
  category: TaxCategory;
  label: string;
  note?: string;
  amountCents: number;
  accounts: ReportRow[];
};

export type TaxLine = {
  kind: "INCOME" | "EXPENSE";
  /** "line 8", "Schedule K, line 13a"; null when the company has no form chosen. */
  line: string | null;
  amountCents: number;
  categories: TaxCategoryTotal[];
};

export type TaxReport = {
  form: { id: TaxForm; name: string; short: string; revision: number } | null;
  /** Why there is no form: a nonprofit files one we don't map; anyone else hasn't said what the company is. */
  noForm: "nonprofit" | "not-set" | null;
  /** The year of form this return goes on: the calendar year the tax year began in. */
  formYear: number;
  lines: TaxLine[];
  /** Categories the form has no place for: an owner's pay on Schedule C, what isn't deductible. */
  offForm: Array<TaxCategoryTotal & { kind: "INCOME" | "EXPENSE" }>;
  /** Accounts with a figure this year and no tax line. */
  unassigned: Array<ReportRow & { kind: "INCOME" | "EXPENSE" }>;
  /** Meals as booked, in full: usually half is deductible. Zero when there are none. */
  mealsCents: number;
  netIncome: number;
};

/** Where a line sits on its form: page 1 in order, then Schedule K. */
function lineOrder(line: string | null): [number, number, string] {
  const m = line?.match(/line (\d+)([a-z]*)$/);
  return [line?.startsWith("Schedule K") ? 1 : 0, m ? Number(m[1]) : 0, m?.[2] ?? ""];
}

export async function taxReport(db: TenantDb, from: Date, to: Date): Promise<TaxReport> {
  const [{ year }, settings] = await Promise.all([
    windowedBalances(db, [{ key: "year", from, to }]),
    db.workspaceSettings.findFirst({ select: { entityType: true, industry: true } }),
  ]);
  const profile = profileOf(settings);
  const formId = taxFormOf(profile?.entityType);
  const byCategory = new Map<TaxCategory, TaxCategoryTotal>();
  const unassigned: TaxReport["unassigned"] = [];
  let netIncome = 0;
  for (const b of year) {
    if ((b.type !== "INCOME" && b.type !== "EXPENSE") || b.signedCents === 0) continue;
    netIncome += b.type === "INCOME" ? b.signedCents : -b.signedCents;
    const row: ReportRow = { id: b.id, code: b.code, name: b.name, amountCents: b.signedCents };
    const category = isTaxCategory(b.taxLine) && TAX_CATEGORIES[b.taxLine].kind === b.type ? b.taxLine : null;
    if (!category) {
      unassigned.push({ ...row, kind: b.type });
      continue;
    }
    const c = TAX_CATEGORIES[category];
    const total = byCategory.get(category) ?? { category, label: c.label, ...("note" in c ? { note: c.note } : {}), amountCents: 0, accounts: [] };
    total.amountCents += b.signedCents;
    total.accounts.push(row);
    byCategory.set(category, total);
  }

  const lines = new Map<string, TaxLine>();
  const offForm: TaxReport["offForm"] = [];
  // In lib/taxForms.ts's own order, which is the form's where it has one.
  for (const category of Object.keys(TAX_CATEGORIES) as TaxCategory[]) {
    const total = byCategory.get(category);
    if (!total) continue;
    const { kind } = TAX_CATEGORIES[category];
    const line = formId ? taxLineOn(formId, category) : null;
    if (formId && line === null) {
      offForm.push({ ...total, kind });
      continue;
    }
    // With no form each category is a line of its own.
    const key = `${kind}:${line ?? category}`;
    const at = lines.get(key) ?? { kind, line, amountCents: 0, categories: [] };
    at.amountCents += total.amountCents;
    at.categories.push(total);
    lines.set(key, at);
  }

  return {
    form: formId ? { id: formId, name: TAX_FORMS[formId].name, short: TAX_FORMS[formId].short, revision: TAX_FORMS[formId].revision } : null,
    noForm: formId ? null : profile?.entityType === "NONPROFIT" ? "nonprofit" : "not-set",
    formYear: from.getFullYear(),
    // Income before expense, each down the form. The sort is stable, so categories with no form keep their order.
    lines: [...lines.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "INCOME" ? -1 : 1;
      const [ap, an, al] = lineOrder(a.line);
      const [bp, bn, bl] = lineOrder(b.line);
      return ap - bp || an - bn || al.localeCompare(bl);
    }),
    offForm,
    unassigned,
    mealsCents: byCategory.get("meals")?.amountCents ?? 0,
    netIncome,
  };
}

/** What a reader must know before using the figures, in the order it matters. Shared by the page, the CSV and the assistant's tool. */
export function taxReportNotes(r: TaxReport, money: (cents: number) => string): string[] {
  const notes: string[] = [];
  if (r.noForm === "not-set") notes.push("No business type is set, so there is no form to put these on. An owner sets it in Settings → General.");
  if (r.noForm === "nonprofit") notes.push("A nonprofit files Form 990, 990-EZ or 990-N, which Frac doesn't map. The figures are grouped by kind instead.");
  if (r.form && r.form.revision !== r.formYear) {
    notes.push(`The line numbers are the ${r.form.revision} ${r.form.name}'s, and this year goes on the ${r.formYear} form. Check them against it: the IRS moves lines between years.`);
  }
  if (r.unassigned.length > 0) {
    notes.push(`${r.unassigned.length === 1 ? "One account has" : `${r.unassigned.length} accounts have`} no tax line. ${r.unassigned.length === 1 ? "It is" : "They are"} listed separately, on no line of the form.`);
  }
  if (r.mealsCents !== 0) {
    notes.push(`Meals are ${money(r.mealsCents)} here, as booked. Usually only half of a business meal is deductible (${money(Math.round(r.mealsCents / 2))}); the limit has not been applied.`);
  }
  const categories = r.lines.flatMap((l) => l.categories);
  if (r.form?.id === "SCHEDULE_C" && categories.some((c) => c.category === "interest_income")) notes.push(TAX_CATEGORIES.interest_income.note);
  // The bank feeds book interest there (lib/categorize), beside whatever else is.
  if (r.form && categories.some((c) => c.category === "other_income" && c.accounts.some((a) => a.code === "4900"))) {
    notes.push(
      `4900 Other Income is where the bank feeds put interest. Interest has a place of its own on a return (${
        r.form.id === "SCHEDULE_C" ? "usually Schedule B" : `${r.form.short}, ${taxLineOn(r.form.id, "interest_income")}`
      }): if there is any in it, move it to an account whose tax line is Interest income.`
    );
  }
  if (categories.some((c) => c.category === "returns")) {
    notes.push("Returns and allowances are negative here because they take away from sales. The form asks for them as a positive figure.");
  }
  notes.push("Cash basis, as booked. Depreciation, home office, mileage and any other adjustment made on the return are not here unless they were booked.");
  return notes;
}
