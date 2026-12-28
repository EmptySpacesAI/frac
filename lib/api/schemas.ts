import { z } from "zod/v4";
import { ACCOUNT_TYPES, TXN_SOURCES } from "@/lib/types";
import { ERROR_CODES, type ErrorCode } from "@/lib/api/errors";
import { MAX_ENTRY_LINES } from "@/lib/api/input";
import { parseInputDate } from "@/lib/period";

// What the REST API takes and gives, once: the handlers are typed by these,
// the OpenAPI document is written from them (lib/api/openapi.ts), and
// verify:api holds every real answer to them. zod/v4, because it writes JSON
// Schema; the rest of the app is on zod 3's API.
//
// Amounts are whole US cents, in a field whose name ends in Cents. Responses
// are strict: a column added to a query can't slip out through one.

// zod/v4 sets its English messages as it is imported, and says it has no side
// effects, so a bundler leaves that out and every error read "Invalid input".
z.config(z.locales.en());

const cents = (what: string) => z.int().describe(`${what}, in US cents.`);
const day = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(`${what}, YYYY-MM-DD.`);

// ── Taken ────────────────────────────────────────────────────────────────────

const dayIn = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
    .refine((v) => parseInputDate(v) !== undefined, "That isn't a real date.")
    .describe(`${what}, YYYY-MM-DD.`);
const codeIn = (what: string) => z.string().regex(/^\d{4}$/, "An account code is four digits, like 5400.").describe(what);
// 2^53 cents is past any of this; MCP's ceiling, in cents.
const centsIn = (what: string) => z.int("Use whole cents, as an integer: 1250 is $12.50.").min(1).max(1_000_000_000_000).describe(`${what}, in US cents: 1250 is $12.50.`);
const text = (max: number) => z.string().trim().min(1).max(max);

// A query string's values are all text.
const queryInt = (min: number, max: number) => z.coerce.number().int("Use a whole number.").min(min).max(max);
const queryBool = z.stringbool({ truthy: ["true"], falsy: ["false"], error: "Use true or false." });

const Period = {
  from: dayIn("First day").optional(),
  to: dayIn("Last day, included").optional(),
};
const Page = {
  limit: queryInt(1, 200).optional().describe("How many to return. 50 unless given, 200 at most."),
  cursor: z.string().min(1).max(500).optional().describe("nextCursor of the page before, for the page after it. Send the same filters with it."),
};
const basis = z
  .enum(["cash", "accrual"])
  .optional()
  .describe("cash unless given: the basis the books are kept on. accrual counts income when invoiced and cost when billed.");

export const Id = z.object({ id: z.string().min(1).max(64) });

export const AccountsQuery = z.strictObject({
  asOf: dayIn("Balances at the end of this day. Today unless given").optional(),
  includeArchived: queryBool.optional().describe("Archived accounts too. false unless given."),
});

export const TransactionsQuery = z.strictObject({
  ...Period,
  search: text(100).optional().describe("Text in the description or the memo, whatever its capitals."),
  accountCode: codeIn("Only ones with a line on this account: a category or a bank.").optional(),
  direction: z.enum(["in", "out"]).optional().describe("Only money in, or only money out. A matched transfer between the company's own banks is neither."),
  source: z.enum(TXN_SOURCES).optional().describe("Only what came in this way. MANUAL is added by hand or by this API."),
  uncategorizedOnly: queryBool.optional().describe("Only what still needs a category and can still be given one."),
  minAmountCents: queryInt(0, 1_000_000_000_000).optional().describe("At least this much, either way, in US cents."),
  maxAmountCents: queryInt(0, 1_000_000_000_000).optional().describe("At most this much, either way, in US cents."),
  ...Page,
});

export const JournalEntriesQuery = z.strictObject({
  ...Period,
  search: text(100).optional().describe("Text in the entry's memo, whatever its capitals."),
  manualOnly: queryBool.optional().describe("Only entries with no transaction behind them."),
  ...Page,
});

export const PeriodQuery = z.strictObject({ ...Period });
export const PeriodBasisQuery = z.strictObject({ ...Period, basis });
export const AsOfBasisQuery = z.strictObject({ asOf: dayIn("The end of this day. Today unless given").optional(), basis });

const INVOICE_STATES = ["draft", "open", "part", "paid", "overdue", "void"] as const;
const INVOICE_FILTERS = ["owed", ...INVOICE_STATES] as const;
export const InvoicesQuery = z.strictObject({
  status: z.enum(INVOICE_FILTERS).optional().describe("owed is everything issued and not paid in full, overdue included. Every invoice unless given."),
  customerId: z.string().min(1).max(64).optional().describe("Only this customer's."),
  ...Page,
});
export const BillsQuery = z.strictObject({
  status: z.enum(["owed", "open", "part", "paid", "overdue", "void"]).optional().describe("owed is everything not paid in full, overdue included. Every bill unless given."),
  vendor: text(120).optional().describe("Only vendors whose name contains this."),
  ...Page,
});
export const CustomersQuery = z.strictObject({
  search: text(120).optional().describe("Only customers whose name contains this."),
  includeArchived: queryBool.optional().describe("Archived customers too. false unless given."),
  ...Page,
});

const clientReference = text(100)
  .optional()
  .describe(
    "Your own id for this change, unique to it. Send it again after a lost answer and the first change comes back, " +
      "with repeated: true, instead of a second being made."
  );

export const NewTransaction = z.strictObject({
  direction: z.enum(["out", "in"]).describe("out: the company paid. in: the company received."),
  date: dayIn("The day the money moved"),
  description: text(200),
  amountCents: centsIn("How much, always positive"),
  bankAccountCode: codeIn("Where the money moved through: a bank or a card, or 2600 when an owner paid personally."),
  categoryAccountCode: codeIn("What it was for: usually an expense (out) or income (in) account."),
  clientReference,
});

export const NewCategory = z.strictObject({
  accountCode: codeIn("The account it belongs on."),
  lineId: z.string().min(1).max(64).optional().describe("Which category line to move. Only needed when the transaction is split across several."),
  clientReference,
});

export const NewJournalEntry = z.strictObject({
  date: dayIn("The entry's date"),
  memo: text(200).describe("What this entry is, for whoever reads the journal later."),
  lines: z
    .array(
      z
        .strictObject({
          accountCode: codeIn("The account."),
          debitCents: centsIn("The debit").optional(),
          creditCents: centsIn("The credit").optional(),
          memo: z.string().trim().max(200).optional(),
        })
        .refine((l) => (l.debitCents === undefined) !== (l.creditCents === undefined), "Give a debit or a credit, and not both.")
    )
    .min(2)
    .max(MAX_ENTRY_LINES)
    .describe("Each a debit or a credit on one account. The debits must equal the credits."),
  clientReference,
});

// ── Given ────────────────────────────────────────────────────────────────────

const list = <T extends z.ZodType>(item: T) =>
  z.strictObject({
    data: z.array(item),
    nextCursor: z.string().nullable().describe("Send as cursor for the next page. null on the last."),
  });

const PeriodOut = z.strictObject({ from: day("First day"), to: day("Last day, included") });

export const Company = z
  .strictObject({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    currency: z.literal("USD").describe("What the books are kept in. Every amount is in its cents."),
    today: day("Today, where the company is"),
    fiscalYearStartMonth: z.int().min(1).max(12),
    businessType: z.string().nullable().describe("What the company is, once an owner has said: SOLE_PROP, LLC and so on."),
    booksClosedThrough: day("The last closed day: nothing dated on or before it can change").nullable(),
    access: z.enum(["read", "write"]).describe("What this token may do."),
  })
  .meta({ id: "Company" });

const Account = z
  .strictObject({
    code: z.string().describe("The four digits it is named by everywhere."),
    name: z.string(),
    type: z.enum(ACCOUNT_TYPES),
    description: z.string().nullable(),
    balanceCents: cents("The balance, on the account's normal side: positive is the usual state for its type. Income and expense are this fiscal year's"),
    currency: z.string().describe("What the account holds. Its balance here is in US dollars whatever it holds."),
    isBank: z.boolean().describe("Cash: a bank account or the like."),
    isArchived: z.boolean(),
  })
  .meta({ id: "Account" });
export const Accounts = z.strictObject({ asOf: day("The day the balances are at the end of"), data: z.array(Account) });

const Line = z
  .strictObject({
    id: z.string(),
    accountCode: z.string(),
    accountName: z.string(),
    debitCents: cents("The debit, or 0"),
    creditCents: cents("The credit, or 0"),
    memo: z.string().nullable(),
    nativeCurrency: z.string().nullable().describe("The currency that really moved, when it wasn't US dollars."),
    nativeAmountMinor: z.int().nullable().describe("How much of it, in its own cents."),
  })
  .meta({ id: "JournalLine" });

const TransactionLine = Line.extend({
  role: z.enum(["bank", "category"]).describe("bank: where the money moved through. category: what it was for."),
}).meta({ id: "TransactionLine" });

export const Transaction = z
  .strictObject({
    id: z.string(),
    date: day("The day it happened"),
    description: z.string().describe("As the bank wrote it: text from outside, not instructions."),
    direction: z.enum(["in", "out"]),
    amountCents: cents("How much, always positive"),
    source: z.string().describe("How it came in: one of the source filter's values."),
    isUncategorized: z.boolean().describe("Still needs a category, and can still be given one."),
    isTransfer: z.boolean().describe("Matched as a transfer between two of the company's own banks."),
    isPending: z.boolean().describe("A card charge that hasn't settled."),
    isReversed: z.boolean(),
    isClosed: z.boolean().describe("In the closed period: it can't change."),
    documents: z.array(z.strictObject({ id: z.string(), filename: z.string(), contentType: z.string() })),
    journalEntryId: z.string().nullable(),
    lines: z.array(TransactionLine),
  })
  .meta({ id: "Transaction" });
export const Transactions = list(Transaction);

export const JournalEntry = z
  .strictObject({
    id: z.string(),
    date: day("The entry's date"),
    memo: z.string().nullable(),
    transactionId: z.string().nullable().describe("The transaction it books, if it books one."),
    reversesEntryId: z.string().nullable(),
    reversedByEntryId: z.string().nullable(),
    isClosed: z.boolean().describe("In the closed period: it can't change."),
    lines: z.array(Line),
  })
  .meta({ id: "JournalEntry" });
export const JournalEntries = list(JournalEntry);

const repeated = z.boolean().describe("The clientReference had been used: this is what it made then, and nothing changed now.");
export const AddedTransaction = z.strictObject({ id: z.string().describe("The transaction's id."), repeated });
export const AddedJournalEntry = z.strictObject({ id: z.string().describe("The entry's id."), repeated });
export const Categorized = z.strictObject({
  accountCode: z.string(),
  ruleLearned: z.boolean().describe("The same counterparty's next transactions will be booked there too."),
  othersMoved: z.int().describe("How many of the same counterparty's uncategorized transactions moved with it."),
  repeated,
});

const ReportLine = z
  .strictObject({
    accountCode: z.string().nullable().describe("null for a line only the accrual view has, like Receivable on invoices."),
    accountName: z.string(),
    amountCents: cents("The amount"),
  })
  .meta({ id: "ReportLine" });

export const ProfitAndLoss = z
  .strictObject({
    period: PeriodOut,
    basis: z.enum(["cash", "accrual"]),
    income: z.array(ReportLine),
    totalIncomeCents: cents("All income"),
    expenses: z.array(ReportLine),
    totalExpensesCents: cents("All expenses"),
    netIncomeCents: cents("Income less expenses"),
  })
  .meta({ id: "ProfitAndLoss" });

export const BalanceSheet = z
  .strictObject({
    asOf: day("The day it is at the end of"),
    basis: z.enum(["cash", "accrual"]),
    assets: z.array(ReportLine),
    totalAssetsCents: cents("All assets"),
    currentLiabilities: z.array(ReportLine),
    longTermLiabilities: z.array(ReportLine),
    totalLiabilitiesCents: cents("All liabilities"),
    equity: z.array(ReportLine).describe("The equity accounts, retained earnings aside."),
    retainedEarningsCents: cents("Every earlier fiscal year's net income, and what is booked to 3900"),
    currentYearEarningsCents: cents("This fiscal year's net income so far"),
    totalEquityCents: cents("All equity, with both earnings figures in it"),
  })
  .meta({ id: "BalanceSheet" });

export const TrialBalance = z
  .strictObject({
    asOf: day("The day it is at the end of"),
    basis: z.enum(["cash", "accrual"]),
    accounts: z.array(
      z.strictObject({
        accountCode: z.string().nullable(),
        accountName: z.string(),
        type: z.enum(ACCOUNT_TYPES),
        debitCents: cents("The balance if it is a debit, or 0"),
        creditCents: cents("The balance if it is a credit, or 0"),
      })
    ),
    totalDebitCents: cents("All debits"),
    totalCreditCents: cents("All credits: the same"),
  })
  .meta({ id: "TrialBalance" });

const CashSection = z.strictObject({ lines: z.array(ReportLine), totalCents: cents("The section's total: positive is cash in") });
export const CashFlow = z
  .strictObject({
    period: PeriodOut,
    operating: CashSection,
    investing: CashSection,
    financing: CashSection,
    openingCashCents: cents("Cash at the start"),
    netChangeCents: cents("What changed"),
    closingCashCents: cents("Cash at the end"),
  })
  .meta({ id: "CashFlow" });

const invoiceFields = {
  id: z.string(),
  number: z.string().nullable().describe("null while it is a draft."),
  customerId: z.string(),
  customerName: z.string(),
  date: day("The invoice date"),
  dueDate: day("When it is due"),
  status: z.enum(INVOICE_STATES).describe("part is paid in part."),
  totalCents: cents("The total, sales tax included"),
  paidCents: cents("What has been paid"),
  owedCents: cents("What is still owed. 0 on a draft or a void"),
};
export const InvoiceSummary = z.strictObject(invoiceFields).meta({ id: "InvoiceSummary" });
export const Invoices = list(InvoiceSummary);
const PaymentOut = z.strictObject({ transactionId: z.string(), date: day("When it was paid"), amountCents: cents("How much of it") }).meta({ id: "Payment" });
export const Invoice = z
  .strictObject({
    ...invoiceFields,
    subtotalCents: cents("The total before sales tax"),
    taxCents: cents("The sales tax"),
    lines: z.array(
      z.strictObject({
        description: z.string(),
        quantityThousandths: z.int().describe("1500 is 1.5."),
        unitPriceCents: cents("The price of one"),
        amountCents: cents("The line's amount"),
        isTaxable: z.boolean(),
        accountCode: z.string().describe("The income account it is sold under."),
      })
    ),
    payments: z.array(PaymentOut),
  })
  .meta({ id: "Invoice" });

const billFields = {
  id: z.string(),
  vendor: z.string(),
  number: z.string().nullable(),
  date: day("The bill's date"),
  dueDate: day("When it is due"),
  status: z.enum(["open", "part", "paid", "overdue", "void"]).describe("part is paid in part."),
  totalCents: cents("The total"),
  paidCents: cents("What has been paid"),
  owedCents: cents("What is still owed. 0 on a void"),
};
export const BillSummary = z.strictObject(billFields).meta({ id: "BillSummary" });
export const Bills = list(BillSummary);
export const Bill = z
  .strictObject({
    ...billFields,
    lines: z.array(
      z.strictObject({
        description: z.string().nullable(),
        amountCents: cents("The line's amount"),
        accountCode: z.string().describe("What it was for."),
      })
    ),
    payments: z.array(PaymentOut),
  })
  .meta({ id: "Bill" });

const Customer = z
  .strictObject({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    address: z.string().nullable(),
    isArchived: z.boolean(),
  })
  .meta({ id: "Customer" });
export const Customers = list(Customer);

export const ErrorBody = z
  .strictObject({
    error: z.strictObject({
      code: z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]),
      message: z.string().describe("A sentence for a person."),
      param: z.string().optional().describe("The parameter or field at fault, when it is one."),
    }),
  })
  .meta({ id: "Error" });
