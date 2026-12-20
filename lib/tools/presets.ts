// The exports whose headings are known for certain. Pure data, client-safe.
import type { Role, Treatment } from "@/lib/tools/formats";

/** How a file's columns add up to its net: what each column does to it, and what "Sales" already holds. */
export type Reading = {
  /** 1: the column is signed, and added as it is. -1: it is what was taken off, and is subtracted. "off": it takes off a sale, whichever way it is written, and is given back with a refund. */
  discounts: 1 | -1 | "off";
  refunds: 1 | -1 | "off";
  fees: 1 | -1 | "off";
  /** The Sales column already has these in it. */
  includes: { tax: boolean; tips: boolean; shipping: boolean };
};

export type Preset = {
  /** Headings that together mean this export and no other. */
  needs: string[];
  columns: Partial<Record<Role, string[]>>;
  reading: Reading;
  /** What each value of the type column is, in lower case. Any other is guessed or asked about. */
  types?: Record<string, Treatment>;
  /** Rows sharing a number and a day are one sale, a line of it each. */
  byId?: boolean;
  /** The list above is every type there is: one that isn't on it is asked about, never guessed. */
  allTypes?: boolean;
  /** Rows that moved no money, by a column that has no role of its own. */
  skip?: Array<Told & { why: string }>;
  /** A refund written onto the sale it gives back, with a day of its own: booked as a row of its own, on that day. */
  refund?: { date: string; gross: string; tips: string };
  /** A column that sales and tips together must come to, when the file has no net. */
  total?: string;
  /** What this file can't say, for the person importing it; or only when a column holds something. */
  notes?: Array<string | (Told & { say: string })>;
};
/** Something a column says on a row. */
type Told = { column: string; is: RegExp };

const NOTHING_INSIDE = { tax: false, tips: false, shipping: false };
const SIGNED = { discounts: 1, refunds: 1, fees: 1, includes: NOTHING_INSIDE } as const;

// Each from the vendor's own field reference, or from a real export's heading
// row read by more than this project. A tool without an entry has no export
// whose headings are published, or lets people choose the columns: its
// columns are picked by hand. docs/imports.md says which is which.
// Gusto's payroll journal is in sections, one a payroll: lib/tools/payroll.ts
// lays them out as one table first, with the pay day on every row.
export const PRESETS: Record<string, Preset[]> = {
  // Transactions CSV. A service charge is the shop's own income; a tip isn't.
  square: [
    {
      needs: ["Gross Sales", "Total Collected", "Net Total", "Event Type", "Transaction ID"],
      columns: {
        date: ["Date"],
        id: ["Transaction ID"],
        description: ["Description"],
        type: ["Event Type"],
        status: ["Transaction Status"],
        gross: ["Gross Sales", "Service Charges"],
        discounts: ["Discounts"],
        refunds: ["Partial Refunds"],
        tax: ["Tax"],
        tips: ["Tip"],
        giftSold: ["Gift Card Sales"],
        fees: ["Fees"],
        cash: ["Cash", "Other Tender"],
        giftUsed: ["Square Gift Card"],
        net: ["Net Total"],
      },
      reading: SIGNED,
      types: { payment: "sale", refund: "sale" },
      allTypes: true,
      notes: [
        {
          column: "Other Tender",
          is: /[1-9]/,
          say: "Sales taken as Other Tender are booked to Cash on Hand with the cash. If that was a delivery app or another card reader, move them to where the money is with a journal entry.",
        },
      ],
    },
  ],
  // Payments export: a payment's amount has the tax in it and not the tip.
  clover: [
    {
      needs: ["Payment Date", "Payment ID", "Tender", "Amount", "Tax Amount", "Tip Amount", "Result"],
      columns: {
        date: ["Payment Date"],
        id: ["Payment ID"],
        description: ["Customer Name"],
        type: ["Tender"],
        status: ["Result"],
        currency: ["Currency"],
        gross: ["Amount"],
        refunds: ["Refund Amount"],
        tax: ["Tax Amount"],
        tips: ["Tip Amount"],
      },
      reading: { discounts: "off", refunds: "off", fees: -1, includes: { ...NOTHING_INSIDE, tax: true } },
      notes: [
        "Clover's payments export has no fees in it. They reach the books from the bank, when Clover charges them.",
        "A refund is booked whole as a return, on the day of the sale: the file doesn't say when it was given, or how much of it was tax. One given after you exported a month shows only when you export that month again.",
      ],
    },
  ],
  // PaymentDetails.csv of the data export, and the Payments report, which has the same columns.
  toast: [
    {
      needs: ["Payment Id", "Paid Date", "Check Id", "Amount", "Tip", "Gratuity", "Refund Amount", "Type", "V/MC/D Fees"],
      columns: {
        date: ["Paid Date"],
        id: ["Payment Id"],
        type: ["Type"],
        status: ["Status"],
        gross: ["Amount"],
        tips: ["Tip", "Gratuity"],
        fees: ["V/MC/D Fees"],
      },
      reading: { discounts: "off", refunds: "off", fees: -1, includes: NOTHING_INSIDE },
      notes: [
        "Toast's payments file has no sales tax column, so the tax you collected is inside Sales. Move it to Sales Tax Payable with a journal entry, from Toast's own sales summary.",
        "The fees are Visa, Mastercard and Discover only. American Express fees aren't in the file: they stay in Toast Clearing until you book them from Toast's statement.",
        "A refund is written on the row of its sale. One given after you exported a month shows only when you export that month again; import it then, and the refund is added on its own day.",
      ],
      refund: { date: "Refund Date", gross: "Refund Amount", tips: "Refund Tip Amount" },
      total: "Total",
      skip: [{ column: "Void Date", is: /\S/, why: "Voided" }],
    },
  ],
  // Shopify Payments, the transactions behind the payouts.
  shopify: [
    {
      needs: ["Transaction Date", "Type", "Order", "Payout Status", "Payout Date", "Amount", "Fee", "Net"],
      columns: {
        date: ["Transaction Date"],
        id: ["Order"],
        type: ["Type"],
        currency: ["Currency"],
        gross: ["Amount"],
        fees: ["Fee"],
        net: ["Net"],
      },
      reading: { ...SIGNED, fees: -1 },
      types: {
        charge: "sale",
        refund: "sale",
        refund_failure: "sale",
        chargeback: "sale",
        dispute: "sale",
        payout: "out",
        transfer: "out",
        reserved_funds: "out",
      },
      allTypes: true,
      notes: [
        {
          column: "Type",
          is: /^adjustment$/i,
          say: "Shopify calls several things an adjustment: chargeback fees, Shopify Capital repayments, credits. They all get the one answer you give here, so leave them out if they are mixed and book each with a journal entry.",
        },
        "Shopify's payments file has one amount an order, with the shipping and sales tax inside Sales. Move the tax to Sales Tax Payable with a journal entry, from Shopify's own tax report.",
        "Orders paid another way, such as PayPal or cash, aren't in this file.",
      ],
    },
  ],
  // The itemized "balance change from activity" report.
  stripe: [
    {
      needs: ["balance_transaction_id", "reporting_category", "gross", "fee", "net"],
      columns: {
        // In the account's own time zone. The other is hours ahead: an evening's sales, and a year's last, would be the next day's.
        date: ["created", "created_utc"],
        id: ["balance_transaction_id"],
        description: ["description"],
        type: ["reporting_category"],
        currency: ["currency"],
        gross: ["gross"],
        fees: ["fee"],
        net: ["net"],
      },
      reading: { ...SIGNED, fees: -1 },
      types: {
        charge: "sale",
        refund: "sale",
        refund_failure: "sale",
        dispute: "sale",
        dispute_reversal: "sale",
        partial_capture_reversal: "sale",
        platform_earning: "sale",
        fee: "fee",
        network_cost: "fee",
        tax: "fee",
        payout: "out",
        payout_reversal: "out",
        topup: "out",
        topup_reversal: "out",
        risk_reserved_funds: "out",
        climate_order_purchase: "fee",
        climate_order_refund: "fee",
        contribution: "fee",
      },
      allTypes: true,
      notes: ["Stripe's report doesn't split out sales tax, so any you collected is inside Sales."],
    },
  ],
  // The activity download with its default columns. A PayPal balance is spent from too.
  paypal: [
    {
      needs: ["Date", "Type", "Status", "Currency", "Gross", "Fee", "Net", "Transaction ID"],
      columns: {
        date: ["Date"],
        id: ["Transaction ID"],
        description: ["Name"],
        type: ["Type"],
        status: ["Status"],
        currency: ["Currency"],
        gross: ["Gross"],
        shipping: ["Shipping and Handling Amount"],
        tax: ["Sales Tax"],
        fees: ["Fee"],
        net: ["Net"],
      },
      reading: { ...SIGNED, includes: { tax: true, tips: false, shipping: true } },
      // "Memo": an invoice sent, a payment authorized. The balance never moved.
      skip: [{ column: "Balance Impact", is: /^memo$/i, why: "Memo: the balance didn't change" }],
    },
  ],
  // The month's statement. A heading's "(total)" and the rest are its words.
  venmo: [
    {
      needs: ["ID", "Datetime", "Type", "Status", "Note", "From", "To", "Amount (total)", "Amount (fee)"],
      columns: {
        date: ["Datetime"],
        id: ["ID"],
        description: ["Note"],
        type: ["Type"],
        status: ["Status"],
        gross: ["Amount (total)"],
        tax: ["Amount (tax)"],
        tips: ["Amount (tip)"],
        fees: ["Amount (fee)"],
      },
      reading: { discounts: "off", refunds: "off", fees: "off", includes: { tax: true, tips: true, shipping: false } },
      types: { "standard transfer": "out", "instant transfer": "out" },
      notes: ["Venmo's file has no net to check against. Compare what Venmo Clearing gets with the statement's own ending balance before importing."],
    },
  ],
  // The date range transaction report. "Total" is the sum of every column before it.
  amazon: [
    {
      needs: ["date/time", "settlement id", "type", "order id", "product sales", "selling fees", "total"],
      columns: {
        date: ["date/time"],
        id: ["order id"],
        description: ["description"],
        type: ["type"],
        gross: ["product sales"],
        discounts: ["promotional rebates"],
        shipping: ["shipping credits", "gift wrap credits"],
        tax: [
          "product sales tax",
          "shipping credits tax",
          "giftwrap credits tax",
          "promotional rebates tax",
          "marketplace withheld tax",
        ],
        fees: ["selling fees", "fba fees", "other transaction fees", "Regulatory Fee", "Tax On Regulatory Fee", "other"],
        net: ["total"],
      },
      reading: SIGNED,
      types: {
        order: "sale",
        refund: "sale",
        order_retrocharge: "sale",
        refund_retrocharge: "sale",
        "chargeback refund": "sale",
        "a-to-z guarantee claim": "sale",
        liquidations: "sale",
        // Amazon paying for stock it lost, or taking that back.
        adjustment: "fee",
        "service fee": "fee",
        "fba inventory fee": "fee",
        "fba customer return fee": "fee",
        "shipping services": "fee",
        transfer: "out",
        debt: "out",
      },
      allTypes: true,
      notes: ["The tax Amazon collects and pays over itself comes to nothing here. Only tax left for you to pay goes to Sales Tax Payable."],
    },
  ],
  // The monthly statement: a line for each sale, and one for each fee.
  etsy: [
    {
      needs: ["Date", "Type", "Title", "Info", "Amount", "Fees & Taxes", "Net"],
      columns: {
        date: ["Date"],
        id: ["Info"],
        description: ["Title"],
        type: ["Type"],
        currency: ["Currency"],
        gross: ["Amount"],
        fees: ["Fees & Taxes"],
        net: ["Net"],
      },
      reading: SIGNED,
      types: {
        sale: "sale",
        refund: "sale",
        fee: "fee",
        marketing: "fee",
        shipping: "fee",
        tax: "fee",
        deposit: "out",
        // The shop's own card, paying Etsy's bill: the bank has it.
        payment: "out",
      },
      allTypes: true,
      notes: ["Etsy writes the sales tax it collects and pays over itself into a sale, and takes it off again on a line of its own. Both are booked as the statement has them, so that tax is in Sales and in fees alike."],
    },
  ],
  // The Invoices report. The pre-tax total already has the discount taken off.
  jobber: [
    {
      needs: ["Invoice #", "Client name", "Marked paid date", "Pre-tax total ($)", "Total ($)"],
      columns: {
        date: ["Marked paid date"],
        id: ["Invoice #"],
        description: ["Client name"],
        status: ["Status"],
        gross: ["Pre-tax total ($)"],
        tax: ["Tax amount ($)"],
        net: ["Total ($)"],
      },
      reading: SIGNED,
      notes: [
        "An invoice is booked on the day it was marked paid, and Jobber's processing fees aren't in this file.",
        "Invoices paid by cash, check or bank transfer are in it too. Their deposits go to Jobber Clearing like the rest.",
      ],
    },
  ],
  // The invoice details export: a line of an invoice a row.
  freshbooks: [
    {
      needs: ["Client Name", "Invoice #", "Date Issued", "Date Paid", "Line Subtotal", "Line Total"],
      columns: {
        date: ["Date Paid"],
        id: ["Invoice #"],
        description: ["Client Name"],
        status: ["Invoice Status"],
        currency: ["Currency"],
        gross: ["Line Subtotal"],
        tax: ["Tax 1 Amount", "Tax 2 Amount"],
        net: ["Line Total"],
      },
      reading: SIGNED,
      byId: true,
      notes: [
        "An invoice is booked on the day it was paid, and FreshBooks' processing fees aren't in this file.",
        "Invoices paid by cash, check or bank transfer are in it too. Their deposits go to FreshBooks Clearing like the rest.",
      ],
    },
  ],
  gusto: [
    {
      needs: ["Pay day", "Last Name", "First Name", "Gross Earnings", "Employee Taxes", "Employer Taxes", "Net Pay", "Check Amount"],
      columns: {
        date: ["Pay day"],
        employee: ["Last Name", "First Name"],
        gross: ["Gross Earnings"],
        tips: ["Paycheck Tips"],
        reimbursements: ["Reimbursements"],
        employeeTaxes: ["Employee Taxes"],
        deductions: ["Employee Deductions", "Donations"],
        net: ["Check Amount"],
        employerTaxes: ["Employer Taxes"],
        employerBenefits: ["Employer Contributions"],
        cost: ["Employer Cost"],
      },
      reading: SIGNED,
      notes: ["Gusto pays contractors outside payroll, so they aren't in this file. Their payments are booked from the bank."],
    },
  ],
};
