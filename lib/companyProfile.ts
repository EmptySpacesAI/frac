// What kind of business a company is: how it is taxed (its business type) and
// what it does (its industry). The two pick its chart of accounts
// (lib/workspaces.ts → chartFor), where an owner's money books
// (lib/categorize), and which form its tax lines name (lib/taxForms.ts).
//
// Pure data, imported by client components: no server imports here.
import { z } from "zod";
import { LOANS_PAYABLE_CODE } from "@/lib/accounts";
import type { AccountType } from "@/lib/types";
import type { TaxCategory, TaxForm } from "@/lib/taxForms";

export type ChartAccount = {
  code: string;
  name: string;
  type: AccountType;
  description?: string;
  currency?: string;
  /** The CHART_VERSION that added it (lib/workspaces.ts). */
  since?: number;
  taxLine?: TaxCategory;
  /** An asset that is a bank account. */
  bank?: boolean;
};

export const OWNER_CONTRIBUTIONS_CODE = "3000";
export const OWNER_DRAWS_CODE = "3050";

type EntityDef = {
  label: string;
  hint: string;
  form: TaxForm | null;
  /** The people the categoriser knows as owners, as a word for sentences: "the owner", "a partner". */
  owner: string;
  /**
   * Where money from an owner books, and money to one. A corporation owes an
   * owner what they put in (2600) and pays them a salary (5210); an owner of
   * anything else puts money in as capital and takes it out as a draw, which
   * is not an expense.
   */
  ownerIn: string;
  ownerOut: string;
  /** Its own accounts, and its names for the ones every chart has. */
  accounts: ChartAccount[];
};

const stock: ChartAccount[] = [
  { code: OWNER_CONTRIBUTIONS_CODE, name: "Common Stock", type: "EQUITY", description: "Par value of the shareholders' shares." },
  { code: "3100", name: "Additional Paid-In Capital", type: "EQUITY", description: "What shareholders paid in above par." },
];

export const ENTITY_TYPES = {
  SOLE_PROP: {
    label: "Sole proprietor",
    hint: "One owner, no separate company. Files Schedule C.",
    form: "SCHEDULE_C",
    owner: "the owner",
    ownerIn: OWNER_CONTRIBUTIONS_CODE,
    ownerOut: OWNER_DRAWS_CODE,
    accounts: [
      { code: "2600", name: "Due to Owner", type: "LIABILITY", description: "What the owner paid personally for the business, until the business pays it back." },
      { code: OWNER_CONTRIBUTIONS_CODE, name: "Owner's Contributions", type: "EQUITY", description: "Money the owner put into the business. Not income." },
      { code: OWNER_DRAWS_CODE, name: "Owner's Draws", type: "EQUITY", description: "Money the owner took out. Not an expense: a sole proprietor is taxed on the profit, not on what they draw." },
    ],
  },
  LLC_SINGLE: {
    label: "LLC, one owner",
    hint: "A single-member LLC. Files Schedule C unless it chose to be taxed as a corporation.",
    form: "SCHEDULE_C",
    owner: "the owner",
    ownerIn: OWNER_CONTRIBUTIONS_CODE,
    ownerOut: OWNER_DRAWS_CODE,
    accounts: [
      { code: "2600", name: "Due to Member", type: "LIABILITY", description: "What the member paid personally for the business, until the business pays it back." },
      { code: OWNER_CONTRIBUTIONS_CODE, name: "Member's Contributions", type: "EQUITY", description: "Money the member put into the business. Not income." },
      { code: OWNER_DRAWS_CODE, name: "Member's Draws", type: "EQUITY", description: "Money the member took out. Not an expense: the member is taxed on the profit, not on what they draw." },
    ],
  },
  LLC_MULTI: {
    label: "LLC, several owners",
    hint: "A multi-member LLC. Files Form 1065 unless it chose to be taxed as a corporation.",
    form: "FORM_1065",
    owner: "a member",
    ownerIn: OWNER_CONTRIBUTIONS_CODE,
    ownerOut: OWNER_DRAWS_CODE,
    accounts: [
      { code: "2600", name: "Due to Members", type: "LIABILITY", description: "What a member paid personally for the business, until the business pays it back." },
      { code: OWNER_CONTRIBUTIONS_CODE, name: "Member Contributions", type: "EQUITY", description: "Money the members put into the business. Not income." },
      { code: OWNER_DRAWS_CODE, name: "Member Distributions", type: "EQUITY", description: "Money paid out to members as their share. Not an expense." },
      { code: "5210", name: "Guaranteed Payments to Members", type: "EXPENSE", taxLine: "owner_pay", description: "What a member is paid for their work whatever the profit. File a payment here by hand; a transfer to a member books as a distribution." },
    ],
  },
  PARTNERSHIP: {
    label: "Partnership",
    hint: "Two or more partners. Files Form 1065.",
    form: "FORM_1065",
    owner: "a partner",
    ownerIn: OWNER_CONTRIBUTIONS_CODE,
    ownerOut: OWNER_DRAWS_CODE,
    accounts: [
      { code: "2600", name: "Due to Partners", type: "LIABILITY", description: "What a partner paid personally for the business, until the business pays it back." },
      { code: OWNER_CONTRIBUTIONS_CODE, name: "Partner Contributions", type: "EQUITY", description: "Money the partners put into the business. Not income." },
      { code: OWNER_DRAWS_CODE, name: "Partner Distributions", type: "EQUITY", description: "Money paid out to partners as their share. Not an expense." },
      { code: "5210", name: "Guaranteed Payments to Partners", type: "EXPENSE", taxLine: "owner_pay", description: "What a partner is paid for their work whatever the profit. File a payment here by hand; a transfer to a partner books as a distribution." },
    ],
  },
  S_CORP: {
    label: "S corporation",
    hint: "A corporation or LLC taxed as an S corporation. Files Form 1120-S.",
    form: "FORM_1120S",
    owner: "a shareholder",
    ownerIn: "2600",
    ownerOut: OWNER_DRAWS_CODE,
    accounts: [
      { code: "2600", name: "Due to Shareholders", type: "LIABILITY", description: "Money a shareholder lent the company, or paid on its behalf, until the company pays it back. Not revenue." },
      ...stock,
      { code: OWNER_DRAWS_CODE, name: "Shareholder Distributions", type: "EQUITY", description: "Profit paid out to shareholders. Not an expense, and not wages: a shareholder's salary runs through payroll." },
      { code: "5210", name: "Officer Compensation", type: "EXPENSE", taxLine: "owner_pay", description: "The salary of a shareholder who works in the business. The IRS expects a reasonable one before distributions." },
    ],
  },
  C_CORP: {
    label: "C corporation",
    hint: "A corporation, or an LLC taxed as one. Files Form 1120.",
    form: "FORM_1120",
    owner: "a shareholder",
    ownerIn: "2600",
    ownerOut: "5210",
    accounts: [
      { code: "2600", name: "Due to Shareholders", type: "LIABILITY", description: "Money a shareholder lent the company, or paid on its behalf, until the company pays it back. Not revenue." },
      ...stock,
      { code: "3200", name: "SAFE Notes", type: "EQUITY", description: "Money raised on SAFEs, at the amount received. Moves to Common Stock and APIC when a priced round converts it. Not revenue." },
      { code: "5210", name: "Officer Compensation", type: "EXPENSE", taxLine: "owner_pay", description: "What the company pays its owners who work in it, salary or otherwise." },
    ],
  },
  NONPROFIT: {
    label: "Nonprofit",
    hint: "A tax-exempt organization. Files Form 990, which the tax lines here don't cover.",
    form: null,
    owner: "an officer",
    ownerIn: "2600",
    ownerOut: "5210",
    accounts: [
      { code: "2600", name: "Due to Officers", type: "LIABILITY", description: "What an officer or director paid personally for the organization, until it pays them back." },
      { code: "3010", name: "Net Assets With Donor Restrictions", type: "EQUITY", description: "Gifts and grants a donor limited to a purpose or a time, until the limit is met." },
      { code: "3900", name: "Net Assets Without Donor Restrictions", type: "EQUITY" },
      { code: "4000", name: "Contributions & Donations", type: "INCOME", taxLine: "sales", description: "Gifts from individuals and companies." },
      { code: "4010", name: "Grants", type: "INCOME", taxLine: "sales", description: "Foundation and government grants." },
      { code: "4020", name: "Program Service Revenue", type: "INCOME", taxLine: "sales", description: "Fees for what the organization does: tuition, tickets, services." },
      { code: "4030", name: "Fundraising Events", type: "INCOME", taxLine: "sales" },
      { code: "4040", name: "Membership Dues", type: "INCOME", taxLine: "sales" },
      { code: "5210", name: "Officer Compensation", type: "EXPENSE", taxLine: "owner_pay", description: "What the organization pays its officers and directors." },
      { code: "6200", name: "Program Expenses", type: "EXPENSE", taxLine: "other", description: "Costs of the programs themselves that fit no other account." },
      { code: "6210", name: "Fundraising Expenses", type: "EXPENSE", taxLine: "other" },
      { code: "6220", name: "Grants & Assistance Given", type: "EXPENSE", taxLine: "other", description: "Money the organization gives to people and other organizations." },
    ],
  },
} as const satisfies Record<string, EntityDef>;

export type EntityType = keyof typeof ENTITY_TYPES;
export const ENTITY_TYPE_KEYS = Object.keys(ENTITY_TYPES) as [EntityType, ...EntityType[]];

export function isEntityType(v: unknown): v is EntityType {
  return typeof v === "string" && Object.hasOwn(ENTITY_TYPES, v);
}

/** The form a company's tax lines name; null before its type is set, and for a nonprofit. */
export function taxFormOf(entityType: string | null | undefined): TaxForm | null {
  return isEntityType(entityType) ? ENTITY_TYPES[entityType].form : null;
}

const SALES_TAX: ChartAccount = { code: "2100", name: "Sales Tax Payable", type: "LIABILITY", description: "Sales tax collected from customers, owed to the state. Not income; paying it over isn't an expense." };
const INVENTORY: ChartAccount = { code: "1300", name: "Inventory", type: "ASSET", description: "Goods bought to sell, at cost, until they sell." };

type IndustryDef = { label: string; hint: string; accounts: ChartAccount[] };

export const INDUSTRIES = {
  SERVICES: {
    label: "Professional services",
    hint: "Consultants, agencies, freelancers, studios.",
    accounts: [
      { code: "4000", name: "Service Revenue", type: "INCOME", taxLine: "sales", description: "What clients pay for the work." },
      { code: "4010", name: "Reimbursed Expenses", type: "INCOME", taxLine: "sales", description: "Costs a client pays back. Income, with the cost itself in its own expense account." },
      { code: "6200", name: "Training & Continuing Education", type: "EXPENSE", taxLine: "other" },
      { code: "6210", name: "Dues & Memberships", type: "EXPENSE", taxLine: "other", description: "Professional bodies and trade associations." },
    ],
  },
  TRADES: {
    label: "Trades and construction",
    hint: "Contractors, plumbers, electricians, landscapers.",
    accounts: [
      SALES_TAX,
      { code: "4000", name: "Job Revenue", type: "INCOME", taxLine: "sales", description: "What customers pay for jobs." },
      { code: "6000", name: "Job Materials", type: "EXPENSE", taxLine: "cogs", description: "Materials bought for customers' jobs." },
      { code: "6010", name: "Subcontractors", type: "EXPENSE", taxLine: "contract_labor", description: "Other trades paid to work on your jobs. A US subcontractor paid enough in a year gets a 1099-NEC: Reports → 1099s has the list." },
      { code: "6020", name: "Equipment Rental", type: "EXPENSE", taxLine: "rent_equipment" },
      { code: "6030", name: "Permits & Inspections", type: "EXPENSE", taxLine: "taxes_licenses" },
      { code: "6200", name: "Tools & Small Equipment", type: "EXPENSE", taxLine: "supplies", description: "Hand and power tools that aren't worth depreciating." },
      { code: "6210", name: "Uniforms & Safety Gear", type: "EXPENSE", taxLine: "other" },
    ],
  },
  RESTAURANT: {
    label: "Restaurant, café or bar",
    hint: "Anything that serves food or drink.",
    accounts: [
      SALES_TAX,
      { code: "2110", name: "Tips Payable", type: "LIABILITY", description: "Card tips collected for staff, until they are paid out. Not income." },
      { code: "4000", name: "Food Sales", type: "INCOME", taxLine: "sales" },
      { code: "4010", name: "Beverage Sales", type: "INCOME", taxLine: "sales" },
      { code: "4020", name: "Catering & Events", type: "INCOME", taxLine: "sales" },
      { code: "6000", name: "Food Cost", type: "EXPENSE", taxLine: "cogs", description: "Food bought to cook and sell." },
      { code: "6010", name: "Beverage Cost", type: "EXPENSE", taxLine: "cogs" },
      { code: "6020", name: "Packaging & Disposables", type: "EXPENSE", taxLine: "cogs", description: "Takeaway boxes, cups, napkins." },
      { code: "6200", name: "Delivery App Fees", type: "EXPENSE", taxLine: "commissions", description: "What DoorDash, Uber Eats and the like keep." },
      { code: "6210", name: "Kitchen Supplies & Smallwares", type: "EXPENSE", taxLine: "supplies" },
      { code: "6220", name: "Linen & Cleaning", type: "EXPENSE", taxLine: "other" },
    ],
  },
  RETAIL: {
    label: "Retail and online stores",
    hint: "Shops and e-commerce: anything that sells goods.",
    accounts: [
      INVENTORY,
      SALES_TAX,
      { code: "4000", name: "Product Sales", type: "INCOME", taxLine: "sales" },
      { code: "4010", name: "Shipping Income", type: "INCOME", taxLine: "sales", description: "Shipping charged to customers." },
      { code: "4050", name: "Returns & Discounts", type: "INCOME", taxLine: "returns", description: "Refunds and discounts given. It runs negative: it takes away from sales." },
      { code: "6000", name: "Cost of Goods Sold", type: "EXPENSE", taxLine: "cogs", description: "What the goods you sold cost you." },
      { code: "6010", name: "Shipping & Freight", type: "EXPENSE", taxLine: "cogs", description: "Getting stock in and orders out." },
      { code: "6200", name: "Marketplace & Merchant Fees", type: "EXPENSE", taxLine: "commissions", description: "What Shopify, Amazon, Etsy and the card processor keep." },
      { code: "6210", name: "Packaging", type: "EXPENSE", taxLine: "supplies" },
    ],
  },
  CLINIC: {
    label: "Clinic or practice",
    hint: "Medical, dental, therapy, veterinary.",
    accounts: [
      { code: "4000", name: "Patient Fees", type: "INCOME", taxLine: "sales", description: "What patients pay directly." },
      { code: "4010", name: "Insurance Reimbursements", type: "INCOME", taxLine: "sales", description: "What insurers pay for patients' care." },
      { code: "4050", name: "Patient Refunds", type: "INCOME", taxLine: "returns", description: "Money paid back to patients and insurers. It runs negative." },
      { code: "6200", name: "Medical & Clinical Supplies", type: "EXPENSE", taxLine: "supplies" },
      { code: "6210", name: "Lab Fees", type: "EXPENSE", taxLine: "other" },
      { code: "6220", name: "Malpractice Insurance", type: "EXPENSE", taxLine: "insurance" },
      { code: "6230", name: "Licenses & Continuing Education", type: "EXPENSE", taxLine: "other" },
      { code: "6240", name: "Billing Services", type: "EXPENSE", taxLine: "legal_professional", description: "An outside medical billing company." },
    ],
  },
  CANNABIS: {
    label: "Cannabis",
    hint: "Dispensaries, growers, processors.",
    accounts: [
      INVENTORY,
      { ...SALES_TAX, name: "Sales & Excise Tax Payable", description: "Sales and excise tax collected, owed to the state. Not income." },
      { code: "4000", name: "Product Sales", type: "INCOME", taxLine: "sales" },
      // While section 280E applies to the business, only cost of goods sold
      // comes off its federal income, so product costs keep their own accounts.
      { code: "6000", name: "Cost of Goods Sold", type: "EXPENSE", taxLine: "cogs", description: "What the product you sold cost you. While section 280E applies, this is the only cost that reduces federal taxable income: keep product costs here and in 6010 and 6020, apart from the rest." },
      { code: "6010", name: "Cultivation & Production Costs", type: "EXPENSE", taxLine: "cogs", description: "Growing and making product: nutrients, grow utilities, production labor." },
      { code: "6020", name: "Testing & Packaging", type: "EXPENSE", taxLine: "cogs" },
      { code: "6200", name: "Licensing & Compliance", type: "EXPENSE", taxLine: "taxes_licenses" },
      { code: "6210", name: "Security", type: "EXPENSE", taxLine: "other" },
    ],
  },
  REAL_ESTATE: {
    label: "Real estate",
    hint: "Rental owners and property managers.",
    accounts: [
      { code: "1500", name: "Buildings & Improvements", type: "ASSET", description: "What the buildings cost, and what was spent improving them." },
      { code: "1510", name: "Land", type: "ASSET", description: "What the land cost. Land isn't depreciated." },
      { code: "2300", name: "Security Deposits Held", type: "LIABILITY", description: "Tenants' deposits. Theirs until kept: not income." },
      { code: "4000", name: "Rental Income", type: "INCOME", taxLine: "sales" },
      { code: "4010", name: "Late Fees & Tenant Charges", type: "INCOME", taxLine: "sales" },
      { code: "6200", name: "Property Management Fees", type: "EXPENSE", taxLine: "commissions" },
      { code: "6210", name: "Property Taxes", type: "EXPENSE", taxLine: "taxes_licenses" },
      { code: "6220", name: "Mortgage Interest", type: "EXPENSE", taxLine: "interest_mortgage", description: "The interest part of a mortgage payment. The principal part pays down 2500, not an expense." },
      { code: "6230", name: "HOA & Condo Fees", type: "EXPENSE", taxLine: "other" },
      { code: "6240", name: "Cleaning & Turnover", type: "EXPENSE", taxLine: "repairs", description: "Getting a unit ready between tenants." },
    ],
  },
  OTHER: { label: "Something else", hint: "A general chart you can add to.", accounts: [] },
} as const satisfies Record<string, IndustryDef>;

export type Industry = keyof typeof INDUSTRIES;
export const INDUSTRY_KEYS = Object.keys(INDUSTRIES) as [Industry, ...Industry[]];

export function isIndustry(v: unknown): v is Industry {
  return typeof v === "string" && Object.hasOwn(INDUSTRIES, v);
}

/**
 * What every company with a business type has, whatever it does, on top of
 * the accounts the feeds and the categoriser book to (lib/workspaces.ts).
 */
export const SMALL_BUSINESS_ACCOUNTS: ChartAccount[] = [
  // Long-term on the balance sheet, and left out of what the Overview sets against cash (lib/accounts.ts → isLongTermLiability).
  { code: LOANS_PAYABLE_CODE, name: "Loans Payable", type: "LIABILITY", description: "What is still owed on loans. A payment's principal comes off here; only its interest is an expense." },
  { code: "4000", name: "Sales", type: "INCOME", taxLine: "sales", description: "What customers pay you." },
  // The same accounts the vendor table files to on every chart (lib/categorize/vendors.ts), in a shop's words.
  { code: "5000", name: "Software & Subscriptions", type: "EXPENSE", taxLine: "other", description: "The apps the business runs on: point of sale, scheduling, accounting, email." },
  { code: "5100", name: "Website & Hosting", type: "EXPENSE", taxLine: "other", description: "The website, its hosting and domain, and other online services the business runs on." },
  { code: "5750", name: "Sales Tools & Commissions", type: "EXPENSE", taxLine: "commissions", description: "Sales software, lead services and commissions paid for bringing in work." },
  { code: "5850", name: "Taxes & Licenses", type: "EXPENSE", taxLine: "taxes_licenses", description: "State and local business taxes, licenses, registered agent and filing fees. Not sales tax, and not income tax." },
  { code: "6100", name: "Rent", type: "EXPENSE", taxLine: "rent_property", description: "The shop, office or unit you rent." },
  { code: "6110", name: "Utilities", type: "EXPENSE", taxLine: "utilities", description: "Power, water, gas, internet, phone." },
  { code: "6120", name: "Repairs & Maintenance", type: "EXPENSE", taxLine: "repairs" },
  { code: "6130", name: "Vehicle Expenses", type: "EXPENSE", taxLine: "car_truck", description: "Fuel, servicing, insurance and parking for business vehicles." },
  { code: "6140", name: "Interest Expense", type: "EXPENSE", taxLine: "interest_other", description: "Interest on loans and cards." },
  { code: "6150", name: "Depreciation", type: "EXPENSE", taxLine: "depreciation" },
  { code: "6160", name: "Supplies", type: "EXPENSE", taxLine: "supplies" },
  { code: "6170", name: "Employee Benefits", type: "EXPENSE", taxLine: "employee_benefits", description: "Health insurance and other benefits for employees." },
  { code: "6180", name: "Charitable Contributions", type: "EXPENSE", taxLine: "charitable" },
];

export type CompanyProfile = { entityType: EntityType; industry: Industry };

/** "S corporation · Restaurant, café or bar", for a settings row. */
export function profileLabel(p: CompanyProfile): string {
  return p.entityType === "NONPROFIT" ? ENTITY_TYPES.NONPROFIT.label : `${ENTITY_TYPES[p.entityType].label} · ${INDUSTRIES[p.industry].label}`;
}

/** What a form or a tool sends to say what a company is. */
export const CompanyProfileInput = z.object({ entityType: z.enum(ENTITY_TYPE_KEYS), industry: z.enum(INDUSTRY_KEYS) });
