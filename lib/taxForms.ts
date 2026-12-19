// Where an income or expense account lands on the company's federal return.
//
// An account carries a tax category ("advertising", "meals"), not a line
// number: the same category sits on a different line of each form, the forms
// renumber between years (Schedule C's "Other expenses" moved from 27a to 27b
// for 2026), and a company that changes how it is taxed keeps its categories.
//
// Every line below was read off the IRS's own form, not recalled: Schedule C
// (Form 1040) 2026, Form 1065 2026, Form 1120-S 2026 and Form 1120 2025 (the
// 2026 revision wasn't out), fetched from irs.gov/pub/irs-pdf on 2026-12-19.
// When a form is revised, check its page 1 and Schedule K against this file
// and move `revision`.

export const TAX_FORMS = {
  SCHEDULE_C: { name: "Schedule C (Form 1040)", short: "Schedule C", revision: 2026 },
  FORM_1065: { name: "Form 1065", short: "Form 1065", revision: 2026 },
  FORM_1120S: { name: "Form 1120-S", short: "Form 1120-S", revision: 2026 },
  FORM_1120: { name: "Form 1120", short: "Form 1120", revision: 2025 },
} as const;

export type TaxForm = keyof typeof TAX_FORMS;

/**
 * A place on a form: a page-1 line ("27b"), a Schedule K line ("K13a"), or
 * null when the form has nowhere for it (an owner's pay on Schedule C).
 */
type Place = string | null;

type Category = {
  label: string;
  kind: "INCOME" | "EXPENSE";
  /** In TaxForm order: Schedule C, 1065, 1120-S, 1120. */
  on: [Place, Place, Place, Place];
  note?: string;
};

const FORM_ORDER: TaxForm[] = ["SCHEDULE_C", "FORM_1065", "FORM_1120S", "FORM_1120"];

// The forms' catch-all lines, each of which wants an attached statement:
// Schedule C 27b (Part V), 1065 line 21, 1120-S line 20, 1120 line 26.
const OTHER: [Place, Place, Place, Place] = ["27b", "21", "20", "26"];

export const TAX_CATEGORIES = {
  sales: { label: "Gross receipts or sales", kind: "INCOME", on: ["1", "1a", "1a", "1a"] },
  returns: { label: "Returns and allowances", kind: "INCOME", on: ["2", "1b", "1b", "1b"] },
  interest_income: {
    label: "Interest income",
    kind: "INCOME",
    on: ["6", "K5", "K4", "5"],
    note: "A sole proprietor's bank interest usually goes on Schedule B, not Schedule C.",
  },
  other_income: { label: "Other income", kind: "INCOME", on: ["6", "7", "5", "10"] },

  cogs: { label: "Cost of goods sold", kind: "EXPENSE", on: ["4", "2", "2", "2"] },
  advertising: { label: "Advertising", kind: "EXPENSE", on: ["8", "21", "16", "22"] },
  car_truck: { label: "Car and truck expenses", kind: "EXPENSE", on: ["9", "21", "20", "26"] },
  commissions: { label: "Commissions and fees", kind: "EXPENSE", on: ["10", "21", "20", "26"] },
  contract_labor: { label: "Contract labor", kind: "EXPENSE", on: ["11", "21", "20", "26"] },
  depreciation: { label: "Depreciation", kind: "EXPENSE", on: ["13", "16a", "14", "20"] },
  employee_benefits: { label: "Employee benefit programs", kind: "EXPENSE", on: ["14", "19", "18", "24"] },
  insurance: { label: "Insurance (other than health)", kind: "EXPENSE", on: ["15", "21", "20", "26"] },
  interest_mortgage: { label: "Interest: mortgage", kind: "EXPENSE", on: ["16a", "15", "13", "18"] },
  interest_vehicle: { label: "Interest: vehicle loan", kind: "EXPENSE", on: ["16b", "15", "13", "18"] },
  interest_other: { label: "Interest: other", kind: "EXPENSE", on: ["16c", "15", "13", "18"] },
  legal_professional: { label: "Legal and professional services", kind: "EXPENSE", on: ["17", "21", "20", "26"] },
  office: { label: "Office expense", kind: "EXPENSE", on: ["18", "21", "20", "26"] },
  retirement: { label: "Pension and profit-sharing plans", kind: "EXPENSE", on: ["19", "18", "17", "23"] },
  rent_equipment: { label: "Rent: vehicles, machinery and equipment", kind: "EXPENSE", on: ["20a", "13", "11", "16"] },
  rent_property: { label: "Rent: other business property", kind: "EXPENSE", on: ["20b", "13", "11", "16"] },
  repairs: { label: "Repairs and maintenance", kind: "EXPENSE", on: ["21", "11", "9", "14"] },
  supplies: { label: "Supplies", kind: "EXPENSE", on: ["22", "21", "20", "26"] },
  taxes_licenses: { label: "Taxes and licenses", kind: "EXPENSE", on: ["23", "14", "12", "17"] },
  travel: { label: "Travel", kind: "EXPENSE", on: ["24a", "21", "20", "26"] },
  meals: {
    label: "Meals",
    kind: "EXPENSE",
    on: ["24b", "21", "20", "26"],
    note: "Business meals are generally half deductible; the books hold the full amount.",
  },
  utilities: { label: "Utilities", kind: "EXPENSE", on: ["25", "21", "20", "26"] },
  wages: { label: "Wages", kind: "EXPENSE", on: ["26", "9", "8", "13"] },
  owner_pay: {
    label: "Owner or officer pay",
    kind: "EXPENSE",
    // Guaranteed payments to partners; compensation of officers. A sole
    // proprietor's own pay is a draw, on no line.
    on: [null, "10", "7", "12"],
  },
  bad_debts: { label: "Bad debts", kind: "EXPENSE", on: ["27b", "12", "10", "15"] },
  charitable: { label: "Charitable contributions", kind: "EXPENSE", on: [null, "K13a", "K12a", "19"] },
  other: { label: "Other expenses", kind: "EXPENSE", on: OTHER },
  nondeductible: { label: "Not deductible", kind: "EXPENSE", on: [null, "K18c", "K16c", null] },
} as const satisfies Record<string, Category>;

export type TaxCategory = keyof typeof TAX_CATEGORIES;

export const TAX_CATEGORY_KEYS = Object.keys(TAX_CATEGORIES) as [TaxCategory, ...TaxCategory[]];

export function isTaxCategory(v: unknown): v is TaxCategory {
  return typeof v === "string" && Object.hasOwn(TAX_CATEGORIES, v);
}

/** The categories an account of this type may carry; none for a balance-sheet account. */
export function taxCategoriesFor(type: string): TaxCategory[] {
  return TAX_CATEGORY_KEYS.filter((k) => TAX_CATEGORIES[k].kind === type);
}

/** "line 27b", "Schedule K, line 13a", or null when the form has no place for it. */
export function taxLineOn(form: TaxForm, category: TaxCategory): string | null {
  const place = TAX_CATEGORIES[category].on[FORM_ORDER.indexOf(form)];
  if (place === null) return null;
  return place.startsWith("K") ? `Schedule K, line ${place.slice(1)}` : `line ${place}`;
}

/**
 * A category as a person reads it: "Advertising", and with a form, "Advertising
 * · Schedule C line 8". One the form has no place for says so.
 */
export function taxCategoryLabel(category: TaxCategory, form: TaxForm | null): string {
  const { label } = TAX_CATEGORIES[category];
  if (!form) return label;
  const line = taxLineOn(form, category);
  return line ? `${label} · ${TAX_FORMS[form].short}, ${line}` : `${label} · not on ${TAX_FORMS[form].short}`;
}

/** What the default chart's income and expense accounts are, by code. Uncategorized has none. */
export const DEFAULT_TAX_CATEGORY: Record<string, TaxCategory> = {
  "4000": "sales",
  "4100": "other_income",
  "4900": "other_income",
  "4950": "other_income",
  "5000": "other",
  "5100": "other",
  "5200": "wages",
  "5210": "owner_pay",
  "5250": "insurance",
  "5300": "contract_labor",
  "5400": "office",
  "5500": "travel",
  "5600": "meals",
  "5700": "advertising",
  "5750": "other",
  "5800": "legal_professional",
  "5850": "taxes_licenses",
  "5900": "other",
};
