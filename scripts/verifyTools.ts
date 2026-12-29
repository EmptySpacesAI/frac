// Importing sales and payroll from the tools that run them: reading an export
// through a column mapping, and booking it.
//
//   pnpm run verify:tools
//
// Every file here is made up: the layouts are the tools' own, the people and
// amounts are not. Reading is pure and runs in CI's `check`; the import needs
// a local database (CI's db-check has one). Workspaces are deleted afterwards.
import { local } from "./kit";
import { parseCsv } from "@/lib/csvImport";
import { guessColumns, guessStatus, guessTreatment, toolOf, TOOLS, type ToolDef } from "@/lib/tools/formats";
import { readPayrollFile } from "@/lib/tools/payroll";
import { payrollJournalTable } from "@/lib/tools/payrollJournal";
import { PRESETS } from "@/lib/tools/presets";
import { xlsx, zip } from "./xlsxFile";
import { readXlsx } from "@/lib/xlsx";
import { readSalesFile, toolCents, toolDay, type Choices, type Slot, type ToolFile } from "@/lib/tools/read";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

const csv = (...lines: string[]) => lines.join("\r\n");
const tool = (id: string): ToolDef => toolOf(id)!;
/** The file read, or a throw: for the cases that are about what it says. */
function read(id: string, text: string, choices?: Choices): ToolFile {
  const f = (tool(id).kind === "payroll" ? readPayrollFile : readSalesFile)(tool(id), parseCsv(text), choices);
  if (!f.ok) throw new Error(f.error);
  return f;
}
/** What a whole file does to each account, debits positive. */
function totals(f: ToolFile): Partial<Record<Slot, number>> {
  const t: Partial<Record<Slot, number>> = {};
  for (const e of f.entries) for (const [s, c] of Object.entries(e.amounts) as Array<[Slot, number]>) t[s] = (t[s] ?? 0) + c;
  for (const k of Object.keys(t) as Slot[]) if (t[k] === 0) delete t[k];
  return t;
}
const same = (a: Partial<Record<Slot, number>>, b: Partial<Record<Slot, number>>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const balanced = (f: ToolFile) => f.entries.every((e) => Object.values(e.amounts).reduce((a, b) => a + b, 0) === 0);

// A payments report as a tool with no known export writes one.
const PAYMENTS = csv(
  "Payment Date,Invoice #,Customer,Payment Method,Status,Subtotal,Discount,Tax,Tip,Processing Fee,Net",
  "07/01/2026,1001,Ada Park,Credit Card,Paid,200.00,0.00,16.00,10.00,-6.85,219.15",
  "07/02/2026,1002,Ben Ortiz,Credit Card,Paid,100.00,-10.00,7.20,0.00,-3.12,94.08",
  "07/02/2026,1003,Cleo Marsh,Credit Card,Failed,50.00,0.00,4.00,0.00,0.00,54.00",
  "07/05/2026,1001,Ada Park,Refund,Paid,-200.00,0.00,-16.00,0.00,0.00,-216.00",
  "Total,,,,,150.00,-10.00,11.20,10.00,-9.97,151.23"
);

// ── the exports Frac knows ───────────────────────────────────────────────────
// Each tool's own heading row, with made-up sales under it: what is in the file,
// and what every account should get.
const JOURNAL = csv(
  '"Payroll Journal Report"',
  "",
  '"Corner Shop, LLC"',
  "",
  '"Employee Earnings"',
  '"Weekly Payroll payroll period"," 06/22/2026 - 06/28/2026"',
  '"Pay day"," 07/02/2026"',
  '"Last Name","First Name","Work Address","Employee Type","Payment","Regular (Hours)","Regular (Rate)","Regular (Amount)","Additional Earnings","Paycheck Tips","Gross Earnings","Employee Taxes","Federal Income Tax (Employee)","Social Security (Employee)","Medicare (Employee)","Additional Medicare (Employee)","NY State Tax (Employee)","Employer Taxes","Social Security (Employer)","Medicare (Employer)","FUTA (Employer)","NY Unemployment Tax (Employer)","Net Pay","Reimbursements","Donations","Check Amount","Employer Cost"',
  '"Okafor","Faye","1 Main St, Albany, NY 12207","Paid by the hour","Direct Deposit","40.00","20.00","800.00","0.00","50.00","850.00","115.03","40.00","52.70","12.33","0.00","10.00","70.43","52.70","12.33","5.40","0.00","734.97","24.50","5.00","754.47","920.43"',
  '"Lind","Dov","1 Main St, Albany, NY 12207","Paid by the hour","Check","10.00","18.00","180.00","0.00","","180.00","13.77","0.00","11.16","2.61","0.00","0.00","14.85","11.16","2.61","1.08","0.00","166.23","0.00","0.00","166.23","194.85"',
  '"Payroll Totals","","","","","50.00","38.00","980.00","0.00","50.00","1,030.00","128.80","40.00","63.86","14.94","0.00","10.00","85.28","63.86","14.94","6.48","0.00","901.20","24.50","5.00","920.70","1,115.28"',
  "",
  '"Employee Earnings"',
  '"Regular (Weekly Payroll)"',
  '"Pay period"," 06/29/2026 - 07/05/2026"',
  '"Pay day"," 07/09/2026"',
  '"Last Name","First Name","Work Address","Employee Type","Payment","Regular (Hours)","Regular (Rate)","Regular (Amount)","Additional Earnings","Gross Earnings","Employee Taxes","Federal Income Tax (Employee)","Employer Taxes","Social Security (Employer)","Net Pay","Reimbursements","Donations","Check Amount","Employer Cost"',
  '"Okafor","Faye","1 Main St, Albany, NY 12207","Paid by the hour","Direct Deposit","40.00","20.00","800.00","0.00","800.00","101.20","40.00","66.40","61.20","698.80","0.00","0.00","698.80","866.40"',
  '"Payroll Totals","","","","","40.00","20.00","800.00","0.00","800.00","101.20","40.00","66.40","61.20","698.80","0.00","0.00","698.80","866.40"'
);
type Case = { id: string; file: string; totals: Partial<Record<Slot, number>>; entries: number; leftOut?: string[] };
const KNOWN: Case[] = [
  {
    id: "square",
    file: csv(
      "Date,Time,Time Zone,Gross Sales,Discounts,Service Charges,Net Sales,Gift Card Sales,Tax,Tip,Partial Refunds,Total Collected,Source,Card,Card Entry Methods,Cash,Square Gift Card,Other Tender,Other Tender Type,Tender Note,Fees,Net Total,Transaction ID,Payment ID,Description,Event Type,Transaction Status",
      "2026-07-01,09:14:22,Eastern Time (US & Canada),$20.00,-$2.00,$1.00,$19.00,$0.00,$1.60,$3.00,$0.00,$23.60,Register,$23.60,Tapped,$0.00,$0.00,$0.00,,,-$0.71,$22.89,txA1,payA1,Latte x 4,Payment,Complete",
      "2026-07-01,09:20:00,Eastern Time (US & Canada),$10.00,$0.00,$0.00,$10.00,$0.00,$0.80,$0.00,$0.00,$10.80,Register,$0.00,,$10.80,$0.00,$0.00,,,$0.00,$10.80,txA2,payA2,Beans,Payment,Complete",
      "2026-07-01,10:00:00,Eastern Time (US & Canada),$5.00,$0.00,$0.00,$5.00,$25.00,$0.40,$0.00,$0.00,$30.40,Register,$25.40,Chip,$0.00,$5.00,$0.00,,,-$0.76,$29.64,txA3,payA3,Gift card,Payment,Complete",
      "2026-07-02,11:00:00,Eastern Time (US & Canada),($20.00),$2.00,$0.00,($18.00),$0.00,($1.44),$0.00,$0.00,($19.44),Register,($19.44),,$0.00,$0.00,$0.00,,,$0.00,($19.44),txA4,payA4,Refund,Refund,Complete"
    ),
    entries: 4,
    totals: { clearing: 2289 + 2464 - 1944, cash: 1080, gift: 500 - 2500, fees: 71 + 76, returns: 200 + 1800, sales: -2100 - 1000 - 500, tax: -160 - 80 - 40 + 144, tips: -300 },
  },
  {
    id: "clover",
    file: csv(
      "Payment Date,Payment ID,Tender,Card Brand,Currency,Amount,Tax Amount,Tip Amount,Service Charge Amount,Customer Name,Order ID,Result,# Refunds,Refund Amount",
      "23-Jul-2026 09:34 PM EDT,CLV1,Credit Card,VISA,USD,$21.60,$1.60,$4.00,$0.00,,O1,SUCCESS,0,$0.00",
      "23-Jul-2026 09:40 PM EDT,CLV2,Cash,,USD,$10.80,$0.80,$0.00,$0.00,,O2,SUCCESS,0,$0.00",
      "24-Jul-2026 10:00 AM EDT,CLV3,Debit Card,MC,USD,$32.40,$2.40,$0.00,$0.00,,O3,SUCCESS,1,$5.00",
      "24-Jul-2026 10:05 AM EDT,CLV4,Credit Card,MC,USD,$50.00,$0.00,$0.00,$0.00,,O4,FAIL,0,$0.00"
    ),
    entries: 3,
    leftOut: ["FAIL"],
    totals: { clearing: 2560 + 2740, cash: 1080, returns: 500, sales: -2000 - 1000 - 3000, tax: -160 - 80 - 240, tips: -400 },
  },
  {
    id: "toast",
    file: csv(
      "Payment Id,Order Id,Order #,Paid Date,Order Date,Check Id,Check #,Tab Name,Server,Table,Dining Area,Service,Dining Option,House Account #,Amount,Tip,Gratuity,Total,Swiped Card Amount,Keyed Card Amount,Amount Tendered,Refunded,Refund Date,Refund Amount,Refund Tip Amount,Void User,Void Approver,Void Date,Status,Type,Cash Drawer,Card Type,Other Type,Email,Phone,Last 4 Card Digits,V/MC/D Fees,Receipt,Source",
      "9001,8001,12,7/3/26 6:30 PM,7/3/26 5:10 PM,7001,12,,Sam L,4,Main,Dinner,Dine In,,100.00,18.00,5.00,123.00,123.00,0.00,0.00,,,,,,,,CAPTURED,Credit,,VISA,,,,1111,3.10,r1,In Store",
      "9002,8002,13,7/3/26 7:00 PM,7/3/26 6:10 PM,7002,13,,Sam L,5,Main,Dinner,Dine In,,40.00,0.00,0.00,40.00,0.00,0.00,50.00,,,,,,,,,Cash,Bar,,,,,,0.00,r2,In Store",
      "9003,8003,14,7/4/26 7:00 PM,7/4/26 6:10 PM,7003,14,,Kim D,6,Main,Dinner,Dine In,,30.00,6.00,0.00,36.00,36.00,0.00,0.00,PARTIAL,7/5/26 9:00 AM,10.00,2.00,,,,CAPTURED,Credit,,MC,,,,2222,1.02,r3,In Store",
      "9005,8005,16,7/4/26 9:00 PM,7/4/26 8:10 PM,7005,16,,Kim D,8,Main,Dinner,Dine In,,12.00,0.00,0.00,12.00,0.00,0.00,12.00,,,,,Kim D,Kim D,7/4/26 9:05 PM,,Cash,Bar,,,,,,0.00,r5,In Store",
      "9004,8004,15,7/4/26 8:00 PM,7/4/26 7:10 PM,7004,15,,Kim D,7,Main,Dinner,Dine In,,55.00,0.00,0.00,55.00,55.00,0.00,0.00,,,,,Kim D,Kim D,7/4/26 8:05 PM,VOIDED,Credit,,MC,,,,3333,0.00,r4,In Store"
    ),
    // The refund is an entry of its own, on its own day, and takes the tip back too.
    entries: 4,
    leftOut: ["Voided"],
    totals: { clearing: 12300 - 310 + 3600 - 1200 - 102, cash: 4000, fees: 412, returns: 1000, sales: -17000, tips: -2900 + 200 },
  },
  {
    id: "shopify",
    file: csv(
      "Transaction Date,Type,Order,Card Brand,Card Source,Payout Status,Payout Date,Available On,Amount,Fee,Net,Checkout,Payment Method Name,Presentment Amount,Presentment Currency,Currency",
      "2026-07-01 09:14:22 -0500,charge,#1001,visa,online,paid,2026-07-03,2026-07-03,54.00,1.87,52.13,c1,card,54.00,USD,USD",
      "2026-07-02 10:00:00 -0500,refund,#1001,visa,online,paid,2026-07-05,2026-07-05,-20.00,0.00,-20.00,c1,card,-20.00,USD,USD",
      "2026-07-03 00:00:00 -0500,payout,,,,paid,2026-07-03,2026-07-03,-52.13,0.00,-52.13,,,,,USD"
    ),
    entries: 2,
    leftOut: ["payout"],
    totals: { clearing: 5213 - 2000, fees: 187, returns: 2000, sales: -5400 },
  },
  {
    id: "stripe",
    file: csv(
      "balance_transaction_id,created_utc,created,available_on_utc,available_on,currency,gross,fee,net,reporting_category,source_id,description",
      "txn_a,2026-07-01 14:00:00,2026-07-01 10:00:00,2026-07-03,2026-07-03,usd,250.00,7.55,242.45,charge,ch_a,Invoice 14",
      "txn_b,2026-07-04 14:00:00,2026-07-04 10:00:00,2026-07-04,2026-07-04,usd,-50.00,0.00,-50.00,refund,re_b,REFUND FOR CHARGE",
      "txn_c,2026-08-01 01:00:00,2026-07-31 21:00:00,2026-07-05,2026-07-05,usd,-4.20,0.00,-4.20,fee,,Billing usage",
      "txn_d,2026-07-06 14:00:00,2026-07-06 10:00:00,2026-07-06,2026-07-06,usd,-188.25,0.00,-188.25,payout,po_d,STRIPE PAYOUT"
    ),
    entries: 3,
    leftOut: ["payout"],
    totals: { clearing: 24245 - 5000 - 420, fees: 755 + 420, returns: 5000, sales: -25000 },
  },
  {
    id: "paypal",
    file: csv(
      '"Date","Time","TimeZone","Name","Type","Status","Currency","Gross","Fee","Net","From Email Address","To Email Address","Transaction ID","Item Title","Shipping and Handling Amount","Sales Tax","Balance Impact"',
      '"07/01/2026","09:00:00","PDT","Ivy Chen","Express Checkout Payment","Completed","USD","118.00","-4.61","113.39","ivy@example.com","shop@example.com","PP1","Vase","10.00","8.00","Credit"',
      '"07/02/2026","09:00:00","PDT","Ivy Chen","Payment Refund","Completed","USD","-118.00","4.12","-113.88","shop@example.com","ivy@example.com","PP2","Vase","10.00","8.00","Debit"',
      '"07/03/2026","09:00:00","PDT","Print House","PreApproved Payment Bill User Payment","Completed","USD","-30.00","0.00","-30.00","shop@example.com","print@example.com","PP3","","0.00","0.00","Debit"',
      '"07/04/2026","09:00:00","PDT","","General Withdrawal","Completed","USD","-1,050.00","0.00","-1,050.00","shop@example.com","","PP4","","","","Debit"',
      '"07/05/2026","09:00:00","PDT","Jo Bell","Mobile Payment","Pending","EUR","20.00","0.00","20.00","jo@example.com","shop@example.com","PP5","","","","Credit"',
      '"07/06/2026","09:00:00","PDT","Print House","Payment Refund","Completed","USD","30.00","0.00","30.00","print@example.com","shop@example.com","PP6","","","","Credit"',
      '"07/07/2026","09:00:00","PDT","Jo Bell","Invoice Sent","Completed","USD","118.00","0.00","118.00","jo@example.com","shop@example.com","PP7","","","","Memo"',
      '"07/08/2026","09:00:00","PDT","","Payment Review Release","Completed","USD","500.00","0.00","500.00","","shop@example.com","PP8","","","","Credit"'
    ),
    entries: 2,
    leftOut: [
      "General Withdrawal", "Pending", "PreApproved Payment Bill User Payment: money you spent from the balance",
      "Payment Refund: money given back to you", "Memo: the balance didn't change", "Payment Review Release",
    ],
    totals: { clearing: 11339 - 11388, fees: 461 - 412, returns: 11000, sales: -10000, shipping: -1000 },
  },
  {
    id: "venmo",
    file: csv(
      "Account Statement - (@corner-shop),,,,,,,,,,,,,,,,,,",
      "Account Activity,,,,,,,,,,,,,,,,,,",
      ",ID,Datetime,Type,Status,Note,From,To,Amount (total),Amount (tip),Amount (tax),Amount (fee),Tax Rate,Tax Exempt,Funding Source,Destination,Beginning Balance,Ending Balance,Statement Period Venmo Fees",
      ",,,,,,,,,,,,,,,,$10.00,,",
      ",4100000000000000001,2026-07-01T12:00:00,Payment,Complete,Candles,Ada Park,Corner Shop,+ $53.00,$3.00,$4.00,$1.11,8%,,,Venmo balance,,,",
      ",4100000000000000002,2026-07-02T12:00:00,Payment,Complete,Lunch,Corner Shop,Deli,- $12.00,0,0,,,,Venmo balance,,,,",
      ",4100000000000000003,2026-07-03T12:00:00,Standard Transfer,Issued,,,,- $40.00,0,0,,,,,Bank,,,",
      ",4100000000000000004,2026-07-04T12:00:00,Instant Transfer,Complete,,,,- $40.00,0,0,$0.70,,,,Bank,,,",
      ",,,,,,,,,,,,,,,,,$9.19,$1.81"
    ),
    // A transfer is the bank's to show; what Venmo charged for it isn't.
    entries: 2,
    leftOut: ["Payment: money you spent from the balance", "Standard Transfer", "Instant Transfer"],
    totals: { clearing: 5189 - 70, fees: 111 + 70, sales: -4600, tax: -400, tips: -300 },
  },
  {
    id: "amazon",
    file: csv(
      '"Includes Amazon Marketplace, Fulfillment by Amazon (FBA), and Amazon Webstore transactions"',
      '"All amounts in USD, unless specified"',
      '"Definitions:"',
      '"Sales tax collected: Includes sales tax collected from buyers for product sales, shipping, and gift wrap."',
      '"date/time","settlement id","type","order id","sku","description","quantity","marketplace","fulfillment","order city","order state","order postal","tax collection model","product sales","product sales tax","shipping credits","shipping credits tax","gift wrap credits","giftwrap credits tax","Regulatory Fee","Tax On Regulatory Fee","promotional rebates","promotional rebates tax","marketplace withheld tax","selling fees","fba fees","other transaction fees","other","total"',
      '"Jul 1, 2026 12:03:04 AM PDT","55501","Order","111-1","SKU1","Mug","1","amazon.com","Amazon","AUSTIN","TX","78701","MarketplaceFacilitator","40.00","3.30","5.00","0.41","0","0","0","0","-5.00","-0.41","-3.30","-6.00","-4.75","0","0","29.25"',
      '"Jul 2, 2026 1:00:00 PM PDT","55501","Refund","111-1","SKU1","Mug","1","amazon.com","Amazon","AUSTIN","TX","78701","MarketplaceFacilitator","-40.00","-3.30","0","0","0","0","0","0","0","0","3.30","4.80","0","0","0","-35.20"',
      '"Jul 3, 2026 1:00:00 PM PDT","55501","Service Fee","","","Subscription","","","","","","","","0","0","0","0","0","0","0","0","0","0","0","0","0","0","-39.99","-39.99"',
      '"Jul 4, 2026 1:00:00 PM PDT","55501","Transfer","","","To your account ending in: 999","","","","","","","","0","0","0","0","0","0","0","0","0","0","0","0","0","0","-100.00","-100.00"'
    ),
    entries: 3,
    leftOut: ["Transfer"],
    totals: { clearing: 2925 - 3520 - 3999, fees: 1075 - 480 + 3999, returns: 500 + 4000, sales: -4000, shipping: -500 },
  },
  {
    id: "etsy",
    file: csv(
      "Date,Type,Title,Info,Currency,Amount,Fees & Taxes,Net,Tax Details",
      '"July 30, 2026",Sale,Payment for Order #5001,Order #5001,USD,$32.00,--,$32.00,--',
      '"July 30, 2026",Fee,Transaction fee: Scarf,Order #5001,USD,--,-$2.08,-$2.08,--',
      '"July 29, 2026",Refund,Refund for Order #4990,Order #4990,USD,-$18.00,--,-$18.00,--',
      '"July 29, 2026",Fee,Credit for transaction fee,Order #4990,USD,--,$1.17,$1.17,--',
      '"July 28, 2026",Marketing,Etsy Ads,,USD,--,-$5.00,-$5.00,--',
      '"July 27, 2026",Deposit,$120.00 sent to your bank account,,USD,--,--,--,--'
    ),
    entries: 5,
    leftOut: ["Deposit"],
    totals: { clearing: 3200 - 208 - 1800 + 117 - 500, fees: 208 - 117 + 500, returns: 1800, sales: -3200 },
  },
  {
    id: "jobber",
    file: csv(
      "Invoice #,Client name,Job #s,Issued date,Due date,Marked paid date,Status,Line items,Pre-tax total ($),Total ($),Tax amount ($),Discount ($),Balance ($)",
      '301,Faye Okafor,88,"Jul 01, 2026","Jul 31, 2026","Jul 12, 2026",Paid,Lawn care,180.00,194.85,14.85,20.00,0.00',
      '302,Gus Albright,89,"Jul 02, 2026","Aug 01, 2026",,Awaiting Payment,Hedges,90.00,97.43,7.43,0.00,97.43'
    ),
    entries: 1,
    leftOut: ["Awaiting Payment"],
    totals: { clearing: 19485, sales: -18000, tax: -1485 },
  },
  {
    id: "freshbooks",
    file: csv(
      "Client Name,Invoice #,Date Issued,Date Due,Invoice Status,Date Paid,Item Name,Item Description,Rate,Quantity,Discount Percentage,Line Subtotal,Tax 1 Type,Tax 1 Amount,Tax 2 Type,Tax 2 Amount,Line Total,Currency",
      "Hale Studio,0000041,07/01/2026,07/31/2026,paid,07/09/2026,Design,Logo,100.00,5,0,500.00,Sales Tax,41.25,,0.00,541.25,USD",
      "Hale Studio,0000041,07/01/2026,07/31/2026,paid,07/09/2026,Hosting,One year,120.00,1,0,120.00,,0.00,,0.00,120.00,USD",
      "Ines Roy,0000042,07/02/2026,08/01/2026,sent,,Design,Banner,100.00,2,0,200.00,,0.00,,0.00,200.00,USD"
    ),
    entries: 1,
    leftOut: ["sent"],
    totals: { clearing: 66125, sales: -62000, tax: -4125 },
  },
  {
    id: "gusto",
    file: JOURNAL,
    entries: 2,
    totals: { wages: 98000 + 80000, tipsPaid: 5000, reimbursed: 2450, employerTaxes: 8528 + 6640, taxesOwed: -(12880 + 8528 + 10120 + 6640), deductionsOwed: -500, clearing: -(92070 + 69880) },
  },
];

function knownExports() {
  console.log("\n— the exports that are known —");
  for (const c of KNOWN) {
    const f = read(c.id, c.file);
    const name = tool(c.id).name;
    check(`${name}: known by its headings, and every row adds up`, f.known && f.problems.length === 0 && balanced(f) && f.entries.length === c.entries, [f.known, f.problems, f.entries.length]);
    check(`${name}: each part goes where it belongs`, same(totals(f), c.totals), totals(f));
    if (tool(c.id).kind === "sales") check(`${name}: what isn't a sale is left out and listed`, JSON.stringify(f.leftOut.map((l) => l.why).sort()) === JSON.stringify([...(c.leftOut ?? [])].sort()), f.leftOut);
    check(`${name}: no other tool's export looks like it`, TOOLS.every((t) => t.id === c.id || !(t.kind === "payroll" ? readPayrollFile : readSalesFile)(t, parseCsv(c.file)).ok));
  }
  check("every known export has a file here", Object.keys(PRESETS).sort().join() === KNOWN.map((c) => c.id).sort().join());
  const square = KNOWN.find((c) => c.id === "square")!.file;
  check("a known export with a row that doesn't add up is refused", read("square", square.replace("$22.89", "$22.98")).problems.some((p) => /row 2 .*\$22\.89, the file says \$22\.98/.test(p)));
  const wrong = readSalesFile(tool("stripe"), parseCsv(square));
  check("one tool's export under another's name is sent back", !wrong.ok && /Square's export, not Stripe's/.test(wrong.error));
  check("Amazon's euro file is refused by its own preamble", !readSalesFile(tool("amazon"), parseCsv(KNOWN.find((c) => c.id === "amazon")!.file.replace("amounts in USD", "amounts in EUR"))).ok);
  const fixture = (id: string) => KNOWN.find((c) => c.id === id)!.file;
  check("Stripe's days are the account's own, not a time zone ahead", read("stripe", fixture("stripe")).entries[2].date.toISOString().slice(0, 10) === "2026-07-31");
  check("a Stripe type Stripe has and this doesn't know is asked about, not guessed", read("stripe", fixture("stripe").replace(",refund,", ",financing_payout,")).problems.some((p) => /financing_payout/.test(p)));
  const toast = read("toast", fixture("toast"));
  check("a Toast refund is on the day it was given", toast.entries.some((e) => e.date.toISOString().slice(0, 10) === "2026-07-05" && e.amounts.returns === 1000 && e.amounts.clearing === -1200));
  const earlier = read("toast", fixture("toast").replace("PARTIAL,7/5/26 9:00 AM,10.00,2.00", ",,,"));
  check("…so a month exported again after a refund adds the refund and nothing else", earlier.entries.every((e) => toast.entries.some((t) => t.reference === e.reference)) && earlier.entries.length === toast.entries.length - 1);
  const second = read("toast", fixture("toast").replace("7/5/26 9:00 AM,10.00,2.00", "7/9/26 9:00 AM,15.00,2.00"));
  const refundOf = (x: ToolFile) => x.entries.find((e) => e.amounts.returns)!;
  check("a second refund on one payment is that refund changed, not another beside it", refundOf(second).rowKey === refundOf(toast).rowKey && refundOf(second).reference !== refundOf(toast).reference);
  for (const [what, bad] of [["amount", "7/5/26 9:00 AM,€10.00,2.00"], ["tip", "7/5/26 9:00 AM,10.00,two"], ["date", "soon,10.00,2.00"]]) {
    check(`a Toast refund whose ${what} can't be read is named, not left out`, read("toast", fixture("toast").replace("7/5/26 9:00 AM,10.00,2.00", bad)).problems.some((p) => /can't be read: row 4/.test(p)));
  }
  check("a Toast file with no Total to check against still reads", read("toast", fixture("toast").replace("Gratuity,Total,", "Gratuity,Sum,")).problems.length === 0);
  const sent = read("paypal", fixture("paypal").replace('"-1,050.00","0.00","-1,050.00"', '"-1,050.00","-1.75","-1,051.75"'));
  check("a withdrawal's fee is kept in a file that has a net", sent.problems.length === 0 && totals(sent).fees === 461 - 412 + 175, [sent.problems, totals(sent)]);
  const started = Date.now();
  readSalesFile(tool("square"), [["Date", "Amount", `${" ".repeat(200_000)}x`], ["2026-07-01", "5.00", ""]]);
  check("a heading of nothing but spaces takes no time", Date.now() - started < 1000, Date.now() - started);
  check("a type left out by hand is left out whole, fee and all", read("shopify", fixture("shopify").replace(",refund,#1001,visa,online,paid,2026-07-05,2026-07-05,-20.00,0.00,-20.00", ",adjustment,,,,paid,2026-07-05,2026-07-05,-20.00,15.00,-35.00"), { types: { adjustment: "out" } }).entries.length === 1);
  check("a gratuity inside Toast's amount already is caught by its total", read("toast", fixture("toast").replace("100.00,18.00,5.00,123.00", "105.00,18.00,5.00,123.00")).problems.some((p) => /Toast's own|own Total/.test(p)));
  check("what a column says is only noted when it says it", !read("square", square).notes.some((n) => /Other Tender/.test(n)) && read("square", square.replace("$10.80,$0.00,$0.00,,", "$0.00,$0.00,$10.80,Gift,")).notes.some((n) => /Other Tender/.test(n)));
  const hand = read("stripe", "Date,Type,Amount\r\n2026-07-01,charge,5.00");
  check("another file from a known tool still has its columns picked by hand", !hand.known && hand.entries.length === 1);
}

function pure() {
  console.log("\n— amounts and dates —");
  const money: Array<[string, number | null]> = [
    ["$1,234.56", 123456], ["- $50.00", -5000], ["+ $25.00", 2500], ["$-1.00", -100], ["-$0.04", -4], ["(12.00)", -1200], ["($12.00)", -1200], ["\u22123.50", -350],
    ["--", 0], ["", 0], [".5", 50], ["2.2999999999999998", 230], ["5.0000000000000001E-2", 5], ["USD 4.00", 400],
    ["1.234", null], ["12,50", null], ["€5.00", null], ["£5.00", null], ["abc", null], ["--5", null], ["1E9", null], ["(-5.00)", null], ["($-5.00)", null], ["-(5.00)", null],
  ];
  const off = money.filter(([raw, want]) => toolCents(raw) !== want);
  check("US money in every way the tools write it, and nothing else", off.length === 0, off.map(([r]) => [r, toolCents(r)]));
  const days: Array<[string, string | null]> = [
    ["2026-12-01 09:14:22 -0500", "2026-12-01"], ["12/01/2026", "2026-12-01"], ["12/01/2026, 9:14 AM", "2026-12-01"], ["July 30, 2026", "2026-07-30"],
    ["Dec 1, 2026 12:03:04 AM PST", "2026-12-01"], ["23-Aug-2026 09:34 PM EDT", "2026-08-23"], ["Mon, Dec 7, 2026", "2026-12-07"], ["2026-12-01T09:14:22", "2026-12-01"],
    ["46357", "2026-12-01"], ["Feb 30, 2026", null], ["yesterday", null],
  ];
  const wrong = days.filter(([raw, want]) => (toolDay(raw)?.toISOString().slice(0, 10) ?? null) !== want);
  check("dates in every way the tools write them", wrong.length === 0, wrong.map(([r]) => [r, toolDay(r)]));
  check("a day-first date when the file says so", toolDay("02/07/2026", "dmy")?.toISOString().slice(0, 10) === "2026-07-02");

  console.log("\n— what a word means —");
  const types: Array<[string, string | null]> = [["Payout", "out"], ["Transfer to bank", "out"], ["Bank Transfer", null], ["Deposit", null], ["Subscription Payment", "sale"], ["Debt", "out"], ["Debit Card", "sale"], ["Account Hold", "out"], ["Payout Fee", "fee"], ["Cash", "cash"], ["Gift Card", "gift"], ["Refund", "sale"], ["Credit Card", "sale"], ["Visa", "sale"], ["Zephyr", null], ["", null], ["Failed Payment", null], ["Voided Sale", null], ["Refund failure", "sale"]];
  check("a payout is never a sale, and an unknown word is asked about", types.every(([v, is]) => guessTreatment(v) === is), types.map(([v]) => [v, guessTreatment(v)]));
  const statuses: Array<[string, string | null]> = [["Paid", "in"], ["Completed", "in"], ["", "in"], ["Unpaid", "out"], ["Pending", "out"], ["Voided", "out"], ["Partially refunded", "in"], ["Partially paid", "out"], ["Partial", "out"], ["Lunar", null]];
  check("only money received counts", statuses.every(([v, is]) => guessStatus(v) === is), statuses.map(([v]) => [v, guessStatus(v)]));
  const g = guessColumns(["Client", "Total", "Tax", "Subtotal", "Paid On"]);
  check("columns are guessed by heading: the sales before tax, and the total as the net", g.gross?.[0] === 3 && g.net?.[0] === 1 && g.tax?.[0] === 2 && g.date?.[0] === 4, g);

  console.log("\n— a file with its columns picked by hand —");
  const f = read("housecall", PAYMENTS);
  check("every row adds up and balances", f.problems.length === 0 && f.entries.length === 3 && balanced(f), f.problems);
  check(
    "net to clearing, fees an expense, tax and tips owed, the refund a return",
    same(totals(f), { clearing: 21915 + 9408 - 21600, fees: 685 + 312, returns: 1000 + 20000, sales: -20000 - 10000, tax: -1600 - 720 + 1600, tips: -1000 }),
    totals(f)
  );
  check("the failed payment is left out and said, the totals line isn't a sale", f.leftOut.length === 1 && f.leftOut[0].why === "Failed" && f.leftOut[0].cents === 5400, f.leftOut);
  check("a tool with no known export says so", !f.known);
  const unsigned = read("housecall", PAYMENTS.replace(/,-(6\.85|3\.12),/g, ",$1,").replace("-10.00,7.20", "10.00,7.20"));
  check("fees and discounts written without a minus read the same", unsigned.problems.length === 0 && same(totals(unsigned), totals(f)), totals(unsigned));

  const inclusive = csv("Date,Amount,Sales Tax,Fee,Net Amount", "2026-07-01,108.00,8.00,3.43,104.57", "2026-07-02,54.00,4.00,1.87,52.13");
  const inc = read("honeybook", inclusive);
  check("a sales figure that already has the tax in it is seen from the net", inc.problems.length === 0 && inc.includes.tax && totals(inc).sales === -15000 && totals(inc).tax === -1200, totals(inc));
  const noNet = csv("Date,Amount,Sales Tax,Fee", "2026-07-01,108.00,8.00,3.43");
  const a = read("honeybook", noNet);
  const b = read("honeybook", noNet, { includes: { tax: true } });
  check("with no net the person says whether the tax is inside", a.asksIncludes && totals(a).sales === -10800 && totals(a).clearing === 11257 && totals(b).sales === -10000 && totals(b).clearing === 10457 && a.notes.some((n) => /no net/.test(n)), [totals(a), totals(b)]);

  console.log("\n— files with no net —");
  const unsignedBack = read("housecall", csv("Date,Type,Amount", "2026-07-01,Payment,100.00", "2026-07-02,Refund,40.00", "2026-07-02,Processing Fee,3.00"));
  check("refunds and fees written without a minus are money out, and it is said", same(totals(unsignedBack), { clearing: 5700, sales: -10000, returns: 4000, fees: 300 }) && unsignedBack.notes.some((n) => /no minus/.test(n)), totals(unsignedBack));
  const mirror = read("housecall", csv("Date,Amount,Discount,Fee", "2026-07-01,100.00,10.00,-3.00", "2026-07-02,-100.00,-10.00,3.00"));
  check("a refund gives its discount and its fee back, and leaves nothing behind", same(totals(mirror), { sales: -10000, returns: 10000 }), totals(mirror));
  const spent = read("paypal", csv("Date,Type,Amount", "2026-07-01,PreApproved Payment Bill User Payment,-54.99", "2026-07-01,Payment,10.00"));
  check("money spent from a balance isn't a refund, with or without a known export", spent.entries.length === 1 && /money you spent/.test(spent.leftOut[0]?.why ?? ""), spent.leftOut);
  const gone = csv("Date,Status,Amount", "2026-07-01,Refunded,100.00");
  check("a sale marked refunded is asked about when the file shows no refund", read("clover", gone).statuses[0].is === null && read("clover", csv("Date,Status,Amount,Refund Amount", "2026-07-01,Refunded,100.00,100.00")).problems.length === 0);
  const notCash = read("housecall", csv("Date,Payment Method,Amount,Fee,Net", "2026-07-01,Cash,100.00,0.00,0.00", "2026-07-01,Visa,50.00,1.50,48.50"));
  check("a cash sale with nothing in its net still adds up", notCash.problems.length === 0 && same(totals(notCash), { cash: 10000, clearing: 4850, fees: 150, sales: -15000 }), [notCash.problems, totals(notCash)]);
  const given = read("paypal", csv("Date,Type,Gross,Sales Tax,Fee,Net", "2026-07-01,Payment,108.00,8.00,-3.00,105.00", "2026-07-02,Payment Refund,-108.00,8.00,3.00,-105.00"), { includes: { tax: true } });
  check("a refund's tax goes back whichever way it is signed", same(totals(given), { sales: -10000, returns: 10000 }), totals(given));

  console.log("\n— refusals —");
  const ranOn = read("housecall", csv("Date,Customer,Amount", "2026-07-01,Ada,10.00", '2026-07-02,"27in Monitor,20.00', "2026-07-03,Cleo,30.00", "2026-07-04,Dov,40.00"));
  check("a quote never closed is named, not its rows lost", ranOn.problems.some((p) => /row 3 .*line up/.test(p) || /line up.*row 3/.test(p)), ranOn.problems);
  // Blank rows kept, as the import keeps them (lib/tools/write.ts → toolRows).
  const spacedFile = readSalesFile(tool("housecall"), parseCsv("Exported from the tool\r\n\r\n" + csv("Date,Customer,Amount", "2026-07-01,Ada,10.00", "", "someday,Ben,5.00"), Infinity, Infinity, true));
  const spaced = { problems: spacedFile.ok ? spacedFile.problems : [spacedFile.error] };
  check("a row is named by where it is in the file, the lines above the headings and blank rows counted", spaced.problems.some((p) => /row 6/.test(p)) && !spaced.problems.some((p) => /row [1-5]\b/.test(p)), spaced.problems);
  check("…and so is a comma that moved the cells along", read("housecall", csv("Date,Customer,Amount", "2026-07-01,Smith,120,5.00")).problems.some((p) => /line up/.test(p)));
  check("…even when a spreadsheet gave it a heading with no name", read("housecall", csv("Date,Customer,Amount,", "2026-07-01,Smith,120,5.00")).problems.some((p) => /line up/.test(p)));
  check("a number that only looks like a rounded one is an ID", read("housecall", csv("Date,Transaction ID,Amount", "2026-07-01,4e81207,10.00")).problems.length === 0);
  const short = read("housecall", PAYMENTS.replace("219.15", "218.15"));
  check("a row that doesn't add up to the file's net stops the import and is named", short.problems.length === 1 && /A row doesn't add up/.test(short.problems[0]) && /row 2 \(2026-07-01, 1001\) comes to \$219\.15, the file says \$218\.15/.test(short.problems[0]), short.problems);
  const euro = read("housecall", csv("Date,Amount,Currency", "2026-07-01,10.00,USD", "2026-07-02,12.00,EUR"));
  check("a row in another currency stops it and is named", euro.problems.some((p) => /row 3 \(2026-07-02\): EUR/.test(p)), euro.problems);
  check("…but not one that is left out anyway", read("housecall", csv("Date,Type,Amount,Currency", "2026-07-01,Payment,10.00,USD", "2026-07-02,Payout,-12.00,EUR")).problems.length === 0);
  const ask = read("housecall", csv("Date,Type,Amount", "2026-07-01,Zephyr,10.00"));
  check("a type nobody knows is asked about", ask.types[0].is === null && ask.problems.some((p) => /“Zephyr”/.test(p)), ask.problems);
  check("…and the answer is used", read("housecall", csv("Date,Type,Amount", "2026-07-01,Zephyr,10.00", "2026-07-01,Payment,5.00"), { types: { Zephyr: "fee" } }).problems.length === 0);
  check("a type named like an object's own word is still asked about", read("housecall", csv("Date,Type,Amount", "2026-07-01,constructor,10.00")).types[0].is === null);
  const rounded = read("housecall", csv("Date,Transaction ID,Amount", "2026-07-01,1.9044E+18,10.00"));
  check("numbers a spreadsheet rounded are refused", rounded.problems.some((p) => /rounded by a spreadsheet/.test(p)), rounded.problems);
  check("an amount that isn't one is named", read("housecall", csv("Date,Amount", "2026-07-01,ten")).problems.some((p) => /Amount is “ten”/.test(p)));
  check("dates read two ways are refused", read("housecall", csv("Date,Amount", "13/07/2026,1.00", "07/14/2026,1.00")).problems.some((p) => /day first/.test(p)));
  const mixed = read("housecall", csv("Date,Amount", "13/07/2026,1.00", "02/07/2026,1.00"));
  check("…and a file of day-first dates reads day first", mixed.entries[1].date.toISOString().slice(0, 10) === "2026-07-02");
  check("no date or sales column is asked for", read("housecall", csv("When,How much", "2026-07-01,1.00")).problems.length === 2);
  check("one column can't be two amounts", read("housecall", csv("Date,Amount", "2026-07-01,1.00"), { columns: { date: [0], gross: [1], tax: [1] } }).problems.some((p) => /picked for two things/.test(p)));
  check("a column that isn't in the file is ignored", read("housecall", csv("Date,Amount", "2026-07-01,1.00"), { columns: { date: [0], gross: [1], tax: [99] } }).problems.length === 0);
  check("a file with nothing to read says so", !readSalesFile(tool("housecall"), []).ok && !readSalesFile(tool("housecall"), [["Date", "Amount"]]).ok);

  console.log("\n— the same row, again —");
  const refs = (x: ToolFile) => x.entries.map((e) => e.reference);
  check("a file read twice has the same references", JSON.stringify(refs(read("housecall", PAYMENTS))) === JSON.stringify(refs(f)) && refs(f).every((r) => /^tool:housecall:[0-9a-f]{8}:[0-9a-f]{20}:[0-9a-f]{20}$/.test(r)));
  const twins = read("housecall", csv("Date,Amount", "2026-07-01,5.00", "2026-07-01,5.00"));
  check("two sales exactly alike are two", new Set(refs(twins)).size === 2);
  const renamed = read("housecall", PAYMENTS.replace(/Ada Park/g, "Ada Park-Lee"));
  check("a customer renamed since doesn't make a new sale", JSON.stringify(refs(renamed)) === JSON.stringify(refs(f)));
  const tipped = read("housecall", PAYMENTS.replace("7.20,0.00,-3.12,94.08", "7.20,5.00,-3.12,99.08"));
  check("a tip added since is the same row with other figures", tipped.entries[1].rowKey === f.entries[1].rowKey && tipped.entries[1].reference !== f.entries[1].reference);
}

// A register as a payroll company's report builder writes one.
const REGISTER = csv(
  "Employee Name,Check Date,Gross Pay,Total Taxes,Total Deductions,Net Pay,Employer Taxes,Employer Contributions",
  "Department 100,,,,,,,",
  '"Okafor, Faye",07/02/2026,"2,000.00",400.00,150.00,"1,450.00",153.00,100.00',
  '"Lind, Dov",,"1,000.00",180.00,0.00,820.00,76.50,0.00',
  'Totals for Department 100,,"3,000.00",580.00,150.00,"2,270.00",229.50,100.00',
  '"Roy, Ines",07/16/2026,500.00,60.00,0.00,440.00,38.25,0.00',
  'Grand Total,,"3,500.00",640.00,150.00,"2,710.00",267.75,100.00'
);

function payroll() {
  console.log("\n— payroll —");
  const g = read("gusto", JOURNAL);
  check("Gusto: one entry a pay day, and nobody's name in it", g.entries.map((e) => `${e.date.toISOString().slice(0, 10)} ${e.memo}`).join("|") === "2026-07-02 Gusto payroll, 2 people|2026-07-09 Gusto payroll, 1 person", g.entries.map((e) => e.memo));
  const cut = read("gusto", JOURNAL.replace('"24.50","5.00","754.47"', '"24.50","5.00","704.47"'));
  check("a row whose deduction isn't in a picked column is refused, by its row and not its name", cut.problems.length === 1 && /row 1 comes to \$754\.47, the file says \$704\.47/.test(cut.problems[0]) && !/Okafor/.test(cut.problems[0]), cut.problems);
  const cost = read("gusto", JOURNAL.replace('"920.43"', '"1,020.43"'));
  check("an employer cost that isn't covered is refused", cost.problems.length === 1 && /total cost/.test(cost.problems[0]), cost.problems);

  const r = read("adp", REGISTER);
  check("a register read by its headings: totals and department lines aren't people", !r.known && r.problems.length === 0 && r.entries.length === 2 && balanced(r), [r.problems, r.entries.length]);
  check(
    "wages, taxes and benefits are costs; withheld, deducted and net pay are owed",
    same(totals(r), { wages: 350000, employerTaxes: 26775, benefits: 10000, taxesOwed: -(64000 + 26775), deductionsOwed: -(15000 + 10000), clearing: -271000 }),
    totals(r)
  );
  const minus = read("adp", REGISTER.replace(",400.00,150.00,", ",-400.00,-150.00,").replace(",180.00,0.00,", ",-180.00,0.00,").replace(",60.00,0.00,", ",-60.00,0.00,"));
  check("withheld amounts written as a minus read the same", minus.problems.length === 0 && same(totals(minus), totals(r)), [minus.problems, totals(minus)]);
  const dept = read("adp", csv("Employee,Check Date,Gross Pay,Taxes,Net Pay", "A. Park,07/02/2026,1000.00,200.00,800.00", "Total Department 100,,1000.00,200.00,800.00", "Total Counter Staff,,1000.00,200.00,800.00"));
  check("a subtotal of one person is a subtotal, however it is called", totals(dept).wages === 100000 && dept.leftOut[0]?.rows === 2, [totals(dept), dept.leftOut]);
  const grouped = read("adp", csv("Employee,Check Date,Gross Pay,Taxes,Net Pay", "A. Park,07/03/2026,1000.00,200.00,800.00", ",07/10/2026,1000.00,200.00,800.00", ",07/17/2026,1000.00,200.00,800.00"));
  check("a person's later pay days under one name are pay, not totals", grouped.entries.length === 3 && grouped.problems.length === 0 && grouped.entries[2].memo === "ADP payroll, 1 person", [grouped.problems, grouped.entries.length]);
  const works = read("adp", csv("Company,Employee,Check Date,Gross Pay,Taxes,Net Pay", ...["A. Park", "B. Ortiz", "C. Lee"].map((n) => `Total Fitness LLC,${n},07/03/2026,1000.00,200.00,800.00`)));
  check("people paid alike at a company called Total are people", totals(works).wages === 300000 && works.leftOut.length === 0, [totals(works), works.leftOut]);
  const dated = read("adp", csv("Employee,Check Date,Gross Pay,Taxes,Net Pay", "A. Park,07/02/2026,1000.00,200.00,800.00", "B. Ortiz,07/02/2026,500.00,100.00,400.00", ",07/31/2026,1500.00,300.00,1200.00"));
  check("a nameless row with a date of its own and the figures of a total is asked about", dated.problems.some((p) => /row 4/.test(p) && /no employee/.test(p)), dated.problems);
  const beside = read("adp", csv("Department,Employee,Check Date,Gross Pay,Taxes,Net Pay", "100,A. Park,07/02/2026,1000.00,200.00,800.00", "Totals for Department 100,1 employee,,1000.00,200.00,800.00", "Acme LLC,Total Counter Staff,,1000.00,200.00,800.00"));
  check("a total beside a head count or a company is a total", totals(beside).wages === 100000 && beside.leftOut[0]?.rows === 2, [totals(beside), beside.leftOut]);
  const unpicked = read("adp", csv("Team Member,Check Date,Gross Pay,Taxes,Net Pay", "A. Park,07/02/2026,1000.00,200.00,800.00", "Total Counter Staff,,1000.00,200.00,800.00"));
  check("…and with no Employee column picked", totals(unpicked).wages === 100000, [totals(unpicked), unpicked.problems]);
  const twoAndOne = read("adp", csv("Team Member,Check Date,Gross Pay,Taxes,Net Pay", "A. Park,07/02/2026,500.00,100.00,400.00", "B. Ortiz,07/02/2026,500.00,100.00,400.00", "C. Lee,07/02/2026,1000.00,200.00,800.00"));
  check("with no Employee column, somebody paid what two others are together is asked about, not left out", twoAndOne.problems.some((p) => /row 4/.test(p) && /no employee/.test(p)) && twoAndOne.leftOut.length === 0, [twoAndOne.problems, twoAndOne.leftOut]);
  const sections = Array.from({ length: 400 }, (_, i) => [["Last Name", ...Array.from({ length: 300 }, (_, j) => `h${i}x${j}`)], ["x"]]).flat();
  check("a journal with new headings in every section isn't laid out into millions of cells", payrollJournalTable([["Employee Earnings"], ...sections])!.every((r) => r.length <= 300));
  const silent = read("adp", `${REGISTER.replace("Grand Total", "")}`);
  check("a total that doesn't say so is told by its figures, and listed", silent.problems.length === 0 && same(totals(silent), totals(r)) && silent.leftOut[0]?.rows === 2, [silent.problems, silent.leftOut]);
  const rewards = read("adp", csv("Department,Employee,Check Date,Gross Pay,Net Pay", "Total Rewards,A. Park,07/02/2026,100.00,100.00", "Total Rewards,B. Ortiz,07/02/2026,90.00,90.00", "Ops,,07/02/2026,55.00,55.00"));
  check("a department called Total Rewards has people in it, and a row with no name is named", totals(rewards).wages === 19000 && rewards.problems.length === 1 && /row 4/.test(rewards.problems[0]), [rewards.problems, totals(rewards)]);
  const voided = read("adp", csv("Employee,Check Date,Gross Pay,Taxes,Net Pay,Employer Taxes,Total Cost", "A. Park,07/02/2026,500.00,100.00,400.00,38.25,538.25", "A. Park,07/16/2026,-500.00,-100.00,-400.00,-38.25,-538.25"));
  check("a check voided later takes its own taxes back too", voided.problems.length === 0 && Object.keys(totals(voided)).length === 0 && voided.entries.length === 2, [voided.problems, totals(voided)]);
  check("read by another date column, it is known for another reading", read("adp", REGISTER.replace("Check Date", "Pay Date")).entries[0].reference.split(":")[2] !== r.entries[0].reference.split(":")[2]);
  const noDay = read("gusto", JOURNAL.replace('"Pay day"," 07/09/2026"', '"Pay day",""'));
  check("a Gusto payroll with no pay day is named, not left out", noDay.problems.some((p) => /row 3/.test(p) && /pay date/.test(p)), noDay.problems);
  const undated = csv("Employee,Gross Pay,Taxes,Net Pay", "A. Park,100.00,20.00,80.00");
  check("a file with no pay date asks for one", read("paychex", undated).asksPayDay && read("paychex", undated).problems.length === 1 && read("paychex", undated, { payDay: "2026-07-02" }).entries[0]?.date.toISOString().slice(0, 10) === "2026-07-02");
  check("net pay has to be in the file", read("onpay", csv("Employee,Pay Date,Gross Pay", "A. Park,07/02/2026,100.00")).problems.some((p) => /net pay/.test(p)));
  check("the same payroll exported in another order is the same entry", read("adp", REGISTER.split("\r\n").filter((l) => !/Roy|Dep|Total,/.test(l)).join("\r\n")).entries[0].reference === r.entries[0].reference);
}

const SLUG = "zz-verify-tools";
const OWNER = "zz-verify-tools@example.com";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:tools");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { importToolFile, removeToolEntries, toolRows } = await import("@/lib/tools/write");
  const { moveToClearing, toolBank } = await import("@/lib/tools/deposits");
  const { createJournalEntry } = await import("@/lib/journal");
  const { createManualEntry } = await import("@/lib/manual");
  const { importedTools } = await import("@/lib/tools/status");
  const { profitAndLoss, trialBalance } = await import("@/lib/reports");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");
  const { reclassifyLine, reverseEntry, splitTransaction } = await import("@/lib/journalEdits");
  const { withSyncLock } = await import("@/lib/syncWorkspace");
  const { endOfDay } = await import("@/lib/period");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  const input = (text: string, name = "payments.csv") => ({ name, bytes: new TextEncoder().encode(text) });
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Tools", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "RESTAURANT" } });
    const db = workspaceDb(ws.id);
    const hcp = tool("housecall");
    const ddb = workspaceDb((await createWorkspace({ slug: `${SLUG}-days`, name: "Verify Tools Days", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "RETAIL" } })).id);
    const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
    const balanceOf = async (code: string) => {
      const s = await db.journalLine.aggregate({ where: { account: { code } }, _sum: { debitCents: true, creditCents: true } });
      return Number(s._sum.debitCents ?? 0) - Number(s._sum.creditCents ?? 0);
    };

    check("a tab-separated file with commas in it is read by its tabs", toolRows(hcp, input("Date\tCustomer\tAmount\nJul 1, 2026\tDoe, Jane\t1,200.00\n", "sales.tsv"))[1].join("|") === "Jul 1, 2026|Doe, Jane|1,200.00");

    const gappy = toolRows(hcp, input(["Date\tAmount", ...Array.from({ length: 15_000 }, (_, i) => `2026-07-01\t${i + 1}.00\n`)].join("\n"), "sales.tsv"));
    check("blank lines in a tab-separated file don't push its last rows off", gappy.filter((r) => r.length > 0).length === 15_001 && gappy[gappy.length - 1].join("|") === "2026-07-01|15000.00", gappy.length);

    const register = (rows: string[][], name = "register.xlsx") => ({ name, bytes: xlsx(rows) });
    const heads = ["Employee", "Pay Date", "Gross Pay", "Taxes", "Net Pay", "Employer Contributions"];
    const narrow = await importToolFile(db, tool("onpay"), register([heads, ["A. Park", "07/02/2026", "1,000.00", "200.00", "800.00", "50.00"], ["B. Ortiz", "07/02/2026", "500.00", "100.00", "400.00", ""]]), false);
    check("an Excel row whose last cell is empty isn't out of line", narrow.ok && narrow.problems.length === 0 && narrow.entries === 1, narrow);
    const sheets = zip({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2"><v>46204</v></c><c r="B2"><v>5</v></c></row></sheetData></worksheet>`, "xl/worksheets/sheet2.xml": "<worksheet/>" }, true);
    const many = await importToolFile(db, hcp, { name: "sales.xlsx", bytes: sheets }, false);
    check("a workbook with more sheets than the one read says so", many.ok && many.entries === 1 && many.notes.some((n) => /only the first is read/.test(n)) && narrow.ok && !narrow.notes.some((n) => /only the first/.test(n)), many);
    const pushed = await importToolFile(db, hcp, register([["Date", "Customer", "Amount"], ["2026-07-01", "Smith", "120", "5.00"]], "sales.xlsx"), false);
    check("…and one with a cell past the headings is", pushed.ok && pushed.problems.some((p) => /line up/.test(p)), pushed);

    check("a row of nothing but commas is cut off, not read into millions of cells", toolRows(hcp, input(`Date,Amount\r\n1${",".repeat(500_000)}`))[1].length < 1000);
    check("…nor is an Excel row, past the columns asked for", readXlsx(xlsx([["Date", "Amount", "", "x"]]), 10, 3)[0].length === 2);

    console.log("\n— database: looking first —");
    const before = await db.account.count();
    const look = await importToolFile(db, hcp, input(PAYMENTS), false);
    check("the preview says what each account would get, with the company's own tax and tips accounts", look.ok && !look.imported && look.entries === 3 && ["2100", "2110"].every((c) => look.accounts.some((a) => a.code === c && !a.isNew)) && look.accounts.filter((a) => a.isNew).map((a) => a.name).sort().join() === "Housecall Pro Clearing,Returns & Discounts", look);
    check("…and writes nothing", (await db.account.count()) === before && (await db.journalEntry.count()) === 0);

    console.log("\n— database: the import —");
    const done = await importToolFile(db, hcp, input(PAYMENTS), true);
    const clearing = await db.account.findFirstOrThrow({ where: { name: "Housecall Pro Clearing" } });
    check("the clearing account is a current asset that isn't a bank", done.ok && done.imported && clearing.code === "1210" && clearing.type === "ASSET" && !clearing.isCash, done);
    check("the books balance, and clearing holds what the tool still owes", (await trialBalance(db, endOfDay(day("2026-12-31")))).balanced && (await balanceOf("1210")) === 9723, await balanceOf("1210"));
    const pnl = await profitAndLoss(db, day("2026-07-01"), endOfDay(day("2026-07-31")));
    check("income is sales less what was given back; tax and tips are in neither it nor the costs", pnl.income.reduce((n, r) => n + r.amountCents, 0) === 30000 - 21000 && pnl.expense.reduce((n, r) => n + r.amountCents, 0) === 997 && (await balanceOf("2110")) === -1000 && (await balanceOf("2100")) === -720, pnl);

    console.log("\n— database: importing again —");
    const again = await importToolFile(db, hcp, input(PAYMENTS), true);
    check("the same file adds nothing", again.ok && again.entries === 0 && again.alreadyThere === 3 && (await db.journalEntry.count()) === 3, again);
    const longer = PAYMENTS.replace("Total,", "07/08/2026,1004,Dov Lind,Credit Card,Paid,40.00,0.00,3.20,0.00,-1.55,41.65\r\nTotal,");
    const more = await importToolFile(db, hcp, input(longer), true);
    check("a file that overlaps adds only what is new", more.ok && more.entries === 1 && more.alreadyThere === 3 && (await db.journalEntry.count()) === 4, more);
    const refundLater = csv(PAYMENTS.split("\r\n")[0], "07/09/2026,1004,Dov Lind,Refund,Paid,-40.00,0.00,-3.20,0.00,0.00,-43.20");
    const back = await importToolFile(db, hcp, input(refundLater), true);
    check("a later refund of an invoice already imported is a new row, not a changed one", back.ok && back.entries === 1, back);
    await db.account.update({ where: { id: clearing.id }, data: { name: "Jobs money on its way", code: "1250" } });
    const renamed = await importToolFile(db, hcp, input(longer.replace("07/08/2026,1004", "07/08/2026,1005")), false);
    check("a clearing account renamed and recoded since is still the one used", renamed.ok && renamed.accounts.some((a) => a.slot === "clearing" && a.code === "1250" && !a.isNew), renamed);
    const changed = await importToolFile(db, hcp, input(longer.replace("7.20,0.00,-3.12,94.08", "7.20,5.00,-3.12,99.08")), true);
    check("a sale whose figures changed is refused rather than counted twice", !changed.ok && /imported before with other figures \(2026-07-02\)/.test(changed.error) && (await db.journalEntry.count()) === 5, changed);

    const guess = readSalesFile(hcp, parseCsv(longer));
    const byDay = await importToolFile(db, hcp, { ...input(longer), choices: { columns: { ...(guess.ok ? guess.mapping : {}), id: [] } } }, true);
    check("the same file with another number column picked is refused, not booked twice", !byDay.ok && /another date or number column/.test(byDay.error) && (await db.journalEntry.count()) === 5, byDay);

    const paidOn = (date: string) => csv(PAYMENTS.split("\r\n")[0], "07/10/2026,2001,Eve Ruiz,Credit Card,Paid,10.00,0.00,0.80,0.00,-0.50,10.30", `${date},2002,Flo Diaz,Credit Card,Paid,90.00,0.00,7.20,0.00,-3.00,94.20`, "07/20/2026,2003,Gil Moss,Credit Card,Paid,11.00,0.00,0.88,0.00,-0.50,11.38");
    const asPaid = await importToolFile(ddb, hcp, input(paidOn("07/12/2026")), true);
    const redated = await importToolFile(ddb, hcp, input(paidOn("07/14/2026")), true);
    check("an invoice whose paid date was corrected is refused, not booked on both days, and the day to remove is the old one", asPaid.ok && asPaid.entries === 3 && !redated.ok && /\(2026-07-14\)/.test(redated.error) && /from 2026-07-12 to 2026-07-12/.test(redated.error) && (await ddb.journalEntry.count()) === 3, redated);
    // The file is the corrected row alone: the day it was booked on is outside the file's own days.
    const alone = csv(PAYMENTS.split("\r\n")[0], "08/03/2026,2002,Flo Diaz,Credit Card,Paid,90.00,0.00,7.20,0.00,-3.00,94.20");
    const redatedAlone = await importToolFile(ddb, hcp, input(alone), true);
    check("…and so is one moved into a month exported on its own, where the old day is not among the file's", !redatedAlone.ok && /from 2026-07-12 to 2026-07-12/.test(redatedAlone.error) && (await ddb.journalEntry.count()) === 3, redatedAlone);
    const kept = await createManualEntry(ddb, { date: day("2026-07-12"), memo: "By hand", clientReference: "tool:housecall:mine", lines: [] });
    check("a reference like an import's can't be given to an entry by hand: removing the import would delete it", !kept.ok && /reserved/.test(kept.error), kept);

    console.log("\n— database: taking it back —");
    const first = await db.journalEntry.findFirstOrThrow({ where: { memo: { contains: "Ada Park" }, date: day("2026-07-01") } });
    check("an imported entry can be reversed like any other", (await reverseEntry(db, first.id)).ok);
    const removed = await removeToolEntries(db, hcp, day("2026-07-01"), day("2026-07-02"));
    check("the days asked for are removed, and a reversed entry is left with its reversal", removed.ok && removed.removed === 1 && removed.reversed === 1, removed);
    const both = longer.replace("7.20,0.00,-3.12,94.08", "7.20,5.00,-3.12,99.08");
    const anew = await importToolFile(db, hcp, input(both), true);
    check("the changed file then comes in", anew.ok && anew.entries === 1, anew);
    const tipped = await importToolFile(db, hcp, input(both.replace("200.00,0.00,16.00,10.00,-6.85,219.15", "200.00,0.00,16.00,12.00,-6.85,221.15")), false);
    check("a sale reversed by hand can come in again with other figures", tipped.ok && tipped.entries === 1 && tipped.problems.length === 0, tipped);
    check("a day with nothing from that tool says so", !(await removeToolEntries(db, hcp, day("2025-01-01"), day("2025-01-31"))).ok);
    const so = await importedTools(db);
    check("what has been imported is listed", so.length === 1 && so[0].tool.id === "housecall" && so[0].entries === 5 && so[0].from.toISOString().slice(0, 10) === "2026-07-01" && so[0].to.toISOString().slice(0, 10) === "2026-07-09", so);

    console.log("\n— database: payroll —");
    const catering = await db.account.findFirstOrThrow({ where: { code: "4020" } });
    const gusto = tool("gusto");
    const tipsBefore = await balanceOf("2110");
    const paid = await importToolFile(db, gusto, input(JOURNAL), true);
    check("a payroll imports, one entry a pay day", paid.ok && paid.imported && paid.entries === 2, paid);
    const owed = await db.account.findFirstOrThrow({ where: { name: "Gusto Clearing" } });
    check("net pay is owed on a clearing account of its own, taxes and deductions on theirs", owed.type === "LIABILITY" && owed.code === "2230" && (await balanceOf("2230")) === -161950 && (await balanceOf("2210")) === -38168 && (await balanceOf("2220")) === -500);
    check("wages are gross less the tips, which come out of Tips Payable", (await balanceOf("5200")) === 178000 && (await balanceOf("2110")) === tipsBefore + 5000, await balanceOf("2110"));
    const twice = await importToolFile(db, gusto, input(JOURNAL), true);
    check("the same payroll again adds nothing", twice.ok && twice.entries === 0 && twice.alreadyThere === 2, twice);
    await db.account.update({ where: { id: owed.id }, data: { name: "Net pay owed", code: "2290" } });
    const next = await importToolFile(db, gusto, input(JOURNAL.replace("07/02/2026", "07/16/2026")), false);
    check("a clearing account renamed since is still the one used", next.ok && next.accounts.some((a) => a.slot === "clearing" && a.code === "2290" && !a.isNew), next);
    const fixed = await importToolFile(db, gusto, input(JOURNAL.replace('"0.00","0.00","698.80","866.40"\r\n"Pay', '"10.00","0.00","708.80","866.40"\r\n"Pay')), true);
    check("a payroll corrected since is refused, not added", !fixed.ok && /A payroll was imported before with other figures \(2026-07-09\)/.test(fixed.error), fixed);
    check("wages can only go to an expense", !(await importToolFile(db, gusto, { ...input(JOURNAL), intoId: catering.id }, false)).ok);
    check("…and the import can be taken back", await removeToolEntries(db, gusto, day("2026-07-01"), day("2026-07-31")).then((r) => r.ok && r.removed === 2));

    console.log("\n— database: against the bank —");
    const shop = await createWorkspace({ slug: `${SLUG}-bank`, name: "Verify Tools Bank", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "RETAIL" } });
    const sdb = workspaceDb(shop.id);
    const acct = async (code: string) => (await sdb.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: shop.id, code } } })).id;
    const checking = await sdb.account.create({ data: { code: "1110", name: "Corner Bank Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const bankRow = async (date: string, description: string, cents: number, code: string) => {
      const side = (c: number) => ({ debitCents: Math.max(c, 0), creditCents: Math.max(-c, 0) });
      const entry = await createJournalEntry({ date: day(date), memo: description, lines: [{ accountId: checking.id, ...side(cents) }, { accountId: await acct(code), ...side(-cents) }] }, sdb);
      await sdb.transaction.create({ data: { source: "CSV", date: day(date), description, amountCents: cents, journalEntryId: entry.id } });
    };
    const square = tool("square");
    check("nothing to match before anything is imported", (await toolBank(sdb, square)) === null);
    await bankRow("2026-06-20", "SQUARE INC DES:SQ0620", 9900, "4990");
    await bankRow("2026-07-01", "SQUARE INC DES:SQ0701", 5000, "4000");
    await bankRow("2026-07-02", "SQUARE INC DES:SQ0702", 2289, "4000");
    await bankRow("2026-07-03", "SQUARE INC DES:SQ0703", 520, "4990");
    await bankRow("2026-07-03", "SQUARESPACE PAYMENT", 700, "4990");
    await bankRow("2026-07-03", "SQUARE CAPITAL LOAN", 80000, "4990");
    await bankRow("2026-07-11", "SQUARE INC DES:SQ0711", 4400, "4000");
    await importToolFile(sdb, square, input(KNOWN[0].file), true);
    const twice1 = await toolBank(sdb, square);
    check(
      "deposits filed as income are found by whole words, and counted as twice: not Squarespace, not a loan",
      twice1?.rows.map((r) => `${r.date} ${r.outside}`).join("|") === "2026-07-01 true|2026-07-02 false|2026-07-03 false|2026-07-11 true" && twice1.twiceCents === 2809 && twice1.leftCents === 2809,
      twice1
    );
    const ids = twice1!.rows.filter((r) => !r.outside).map((r) => r.lineId);
    const movedNow = await moveToClearing(sdb, square, ids);
    const after = await toolBank(sdb, square);
    check("moved, the clearing account is at zero and nothing is counted twice", movedNow.ok && movedNow.moved === 2 && after?.leftCents === 0 && after.twiceCents === 0 && after.rows.length === 2, [movedNow, after]);
    const june = await sdb.journalLine.findFirstOrThrow({ where: { journalEntry: { date: day("2026-06-20") }, accountId: { not: checking.id } }, include: { account: true } });
    check(
      "no rule is taught while an older deposit is uncategorized under that name: the rule would take it out of income",
      movedNow.ok && !movedNow.taught && june.account.code === "4990" && (await sdb.categoryRule.count({ where: { account: { name: "Square Clearing" } } })) === 0
    );
    await sdb.journalLine.update({ where: { id: june.id }, data: { accountId: await acct("4000") } });
    await bankRow("2026-07-03", "SQUARE INC DES:SQ0703B", 10, "4000");
    const again2 = await moveToClearing(sdb, square, (await toolBank(sdb, square))!.rows.filter((r) => !r.outside).map((r) => r.lineId));
    const rule = await sdb.categoryRule.findFirst({ where: { account: { name: "Square Clearing" } } });
    check("with that one filed, the next deposit goes to clearing on its own", again2.ok && again2.taught && rule?.direction === "IN" && /square/.test(rule.matchKey), [again2, rule]);
    check("a row that isn't the tool's can't be moved by its id", !(await moveToClearing(sdb, square, [june.id])).ok);
    await bankRow("2026-07-02", "BANKCARD DEP 1234", 100, "4990");
    check("a bank that writes it another way is searched by its words", (await toolBank(sdb, square, "bankcard dep"))?.rows.length === 1 && (await toolBank(sdb, square))?.rows.length === 2);

    await bankRow("2026-06-30", "GUSTO NET 60001", -92070, "5200");
    await bankRow("2026-06-30", "GUSTO TAX 60001", -21408, "5200");
    await bankRow("2026-07-08", "GUSTO 70002", -69880, "5200");
    await bankRow("2026-07-08", "GUSTO 70003", -16760, "5200");
    await bankRow("2026-07-05", "GUSTO FEE 70004", -4600, "5200");
    await bankRow("2026-06-23", "GUSTO NET 50001", -50000, "5200");
    await bankRow("2026-07-06", "GUSTO CND 80005", -30000, "5300");
    await bankRow("2026-07-06", "GUSTO 401K 80006", -500, "5200");
    await importToolFile(sdb, tool("gusto"), input(JOURNAL), true);
    const pays = await toolBank(sdb, tool("gusto"));
    check(
      "a payroll's withdrawals are found from before the pay day; a fee and a contractor stay costs, and taxes are told by their words or amount",
      pays?.rows.map((r) => `${r.cents} ${r.to}`).join("|") === "92070 Gusto Clearing|21408 Payroll Taxes Payable|500 Payroll Deductions Payable|69880 Gusto Clearing|16760 Payroll Taxes Payable" && pays.twiceCents === 200618 && pays.leftCents === 161950,
      pays
    );
    await moveToClearing(sdb, tool("gusto"), pays!.rows.map((r) => r.lineId));
    const learned = (await sdb.categoryRule.findMany({ where: { matchKey: { startsWith: "gusto" } }, include: { account: true } })).map((r) => `${r.matchKey} ${r.account.name}`).sort();
    check("a name the bank gives net pay and taxes alike teaches no rule; names of their own do", learned.join("|") === "gusto 401k Payroll Deductions Payable|gusto net Gusto Clearing|gusto tax Payroll Taxes Payable" || learned.join("|") === "gusto net Gusto Clearing|gusto tax Payroll Taxes Payable", learned);
    const paidOff = await toolBank(sdb, tool("gusto"));
    const taxLeft = await sdb.journalLine.aggregate({ where: { account: { name: "Payroll Taxes Payable" } }, _sum: { debitCents: true, creditCents: true } });
    check("moved, net pay and taxes are paid off, and wages are what people earned", paidOff?.leftCents === 0 && paidOff.rows.length === 0 && Number(taxLeft._sum.debitCents) === Number(taxLeft._sum.creditCents), [paidOff, taxLeft]);
    const gap = KNOWN[0].file.replace(/2026-07-0/g, "2026-09-0").replace(/txA/g, "txS").replace(/payA/g, "payS");
    await importToolFile(sdb, square, input(gap), true);
    await bankRow("2026-08-12", "SQUARE INC DES:SQ0812", 7700, "4000");
    const gapped = (await toolBank(sdb, square))?.rows.find((r) => r.date === "2026-08-12");
    check("a deposit in a month nobody imported, between two that were, isn't counted twice", gapped?.outside === true, gapped);
    await removeToolEntries(sdb, square, day("2026-09-01"), day("2026-09-30"));
    await sdb.account.update({ where: { workspaceId_code: { workspaceId: shop.id, code: "1210" } }, data: { name: "Card sales in transit", code: "1150" } });
    check("a clearing account recoded anywhere is still found", (await toolBank(sdb, square))?.clearing.code === "1150");
    await closeBooks(sdb, day("2026-07-31"));
    const shut = await toolBank(sdb, square);
    check("in a closed month what is counted twice is still shown, and can't be moved", shut?.rows.length === 2 && shut.rows.every((r) => r.stuck === "closed") && !(await moveToClearing(sdb, square, shut.rows.map((r) => r.lineId))).ok, shut);

    const wrongly = shut!.rows[0];
    const fixedLater = await reclassifyLine(sdb, wrongly.lineId, shut!.clearing.id);
    const put = await toolBank(sdb, square);
    check("one put right by a correcting entry is no longer counted twice", fixedLater.ok && put?.rows.length === 1 && put.rows[0].lineId !== wrongly.lineId, [fixedLater, put]);
    await setBooksLock(sdb, null);
    const gone2 = await removeToolEntries(sdb, square, day("2026-07-01"), day("2026-07-31"));
    check("with the last of a tool's entries gone, its deposits are sales again", gone2.ok && gone2.forgot === 1 && (await toolBank(sdb, square)) === null, gone2);

    console.log("\n— database: rules, and taking an import back —");
    const two = await createWorkspace({ slug: `${SLUG}-rules`, name: "Verify Tools Rules", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "RETAIL" } });
    const rdb = workspaceDb(two.id);
    const bank2 = await rdb.account.create({ data: { code: "1110", name: "Corner Bank Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const row2 = async (date: string, description: string, cents: number, code: string) => {
      const other = await rdb.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: two.id, code } } });
      const side = (c: number) => ({ debitCents: Math.max(c, 0), creditCents: Math.max(-c, 0) });
      const entry = await createJournalEntry({ date: day(date), memo: description, lines: [{ accountId: bank2.id, ...side(cents) }, { accountId: other.id, ...side(-cents) }] }, rdb);
      await rdb.transaction.create({ data: { source: "CSV", date: day(date), description, amountCents: cents, journalEntryId: entry.id } });
    };
    const pay = tool("gusto");
    await rdb.account.update({ where: { workspaceId_code: { workspaceId: two.id, code: "5200" } }, data: { isArchived: true } });
    await importToolFile(rdb, pay, input(JOURNAL), true);
    const later = await importToolFile(rdb, pay, input(JOURNAL.replace("07/02/2026", "07/16/2026").replace("07/09/2026", "07/23/2026")), false);
    check("with 5200 archived, the next payroll uses the account the last one added", later.ok && later.accounts.every((a) => !a.isNew), later);
    const wagesCode = (await rdb.account.findFirstOrThrow({ where: { name: "Payroll", isArchived: false } })).code;
    await row2("2026-06-30", "ORIG CO NAME:GUSTO DESCR:NET 60001", -92070, wagesCode);
    await row2("2026-06-12", "ORIG CO NAME:GUSTO DESCR:CND 60002", -30000, "5300");
    await row2("2026-07-01", "GUSTO INSURANCE WORKERS COMP", -60000, "5300");
    const bankSays = await toolBank(rdb, pay);
    check("insurance a person filed as a cost of its own isn't counted twice", bankSays?.twiceCents === 92070 && bankSays.rows.find((r) => r.cents === 60000)?.outside === true, bankSays);
    const mixed = await moveToClearing(rdb, pay, bankSays!.rows.filter((r) => !r.outside).map((r) => r.lineId));
    check("a name a contractor is paid under too teaches no rule", mixed.ok && mixed.moved === 1 && !mixed.taught && (await rdb.categoryRule.count()) === 0, mixed);
    await row2("2026-07-07", "GUSTO 90003", -38168, "5220");
    const employer = (await toolBank(rdb, pay))!.rows.find((r) => r.cents === 38168);
    check("one debit for two payrolls' taxes, filed as the employer's, is counted twice and goes to taxes", employer?.outside === false && employer.to === "Payroll Taxes Payable", employer);
    await row2("2026-07-08", "GUSTO NET 70001", -69880, wagesCode);
    await row2("2026-07-08", "GUSTO TAX 70002", -16760, wagesCode);
    const clean = await moveToClearing(rdb, pay, (await toolBank(rdb, pay))!.rows.filter((r) => !r.outside).map((r) => r.lineId));
    check("names of their own teach a rule each", clean.ok && (await rdb.categoryRule.count()) === 2, clean);
    const own = await rdb.account.findFirstOrThrow({ where: { name: "Payroll Taxes Payable" } });
    await rdb.categoryRule.create({ data: { matchKey: "irs usataxpymt", direction: "OUT", accountId: own.id } });
    const unpaid = await removeToolEntries(rdb, pay, day("2026-07-01"), day("2026-07-31"));
    check("a payroll taken back forgets its rule for taxes too, and names one that isn't its own", unpaid.ok && unpaid.forgot === 2 && unpaid.kept.join() === "irs usataxpymt", unpaid);

    const onpay = tool("onpay");
    await importToolFile(rdb, onpay, register([heads, ["A. Park", "07/02/2026", "1,000.00", "200.00", "800.00", "50.00"]]), true);
    const benefitsCode = (await rdb.journalLine.findFirstOrThrow({ where: { memo: "Employer benefits" }, include: { account: true } })).account.code;
    await row2("2026-04-30", "ONPAY BENEFITS 1", -5000, benefitsCode);
    await row2("2026-07-02", "ONPAY BENEFITS 2", -5000, benefitsCode);
    const held = await moveToClearing(rdb, onpay, (await toolBank(rdb, onpay))!.rows.map((r) => r.lineId));
    check("benefits filed as a cost before the first import don't stop the rule", held.ok && held.moved === 1 && held.taught, held);

    const chart = await createWorkspace({ slug: `${SLUG}-chart`, name: "Verify Tools Chart", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "RETAIL" } });
    const cdb = workspaceDb(chart.id);
    await cdb.account.update({ where: { workspaceId_code: { workspaceId: chart.id, code: "5200" } }, data: { name: "Subcontractors" } });
    const wagesAt = await cdb.account.create({ data: { code: "5150", name: "Payroll", type: "EXPENSE", normalBalance: "DEBIT" } });
    const slotOf = (r: Awaited<ReturnType<typeof importToolFile>>, slot: Slot) => (r.ok ? r.accounts.find((a) => a.slot === slot)?.code : null);
    const renumbered = await importToolFile(cdb, pay, input(JOURNAL), true);
    check("wages go to the account named Payroll, not to whatever is at 5200", slotOf(renumbered, "wages") === "5150", renumbered);
    await cdb.account.update({ where: { workspaceId_code: { workspaceId: chart.id, code: "1080" } }, data: { name: "Chase Checking" } });
    const till = await importToolFile(cdb, square, input(KNOWN[0].file), false);
    check("cash sales don't go into a bank account that is at 1080", till.ok && slotOf(till, "cash") === "1081" && till.accounts.some((a) => a.slot === "cash" && a.isNew && a.name === "Cash on Hand"), till);
    await cdb.account.update({ where: { id: wagesAt.id }, data: { name: "Shop staff" } });
    await cdb.account.create({ data: { code: "2205", name: "State Payroll Taxes Payable", type: "LIABILITY", normalBalance: "CREDIT" } });
    const after2 = await importToolFile(cdb, pay, input(JOURNAL.replace("07/02/2026", "07/16/2026").replace("07/09/2026", "07/23/2026")), false);
    check("the next payroll books to the accounts the last one did", slotOf(after2, "wages") === "5150" && slotOf(after2, "taxesOwed") === slotOf(renumbered, "taxesOwed"), after2);

    await row2("2025-12-10", "SQUARE INC DES:SQ1210", 1000, "4990");
    await setBooksLock(rdb, day("2025-12-31"));
    await importToolFile(rdb, square, input(KNOWN[0].file), true);
    await row2("2026-07-02", "SQUARE INC DES:SQ0702", 2289, "4000");
    const splitRow = async (date: string, description: string, parts: Array<[string, number]>) => {
      await row2(date, description, parts.reduce((n, [, c]) => n + c, 0), parts[0][0]);
      const t = await rdb.transaction.findFirstOrThrow({ where: { description } });
      const r = await splitTransaction(rdb, t.id, await Promise.all(parts.map(async ([code, c]) => ({ accountId: (await rdb.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: two.id, code } } })).id, amountCents: c }))));
      if (!r.ok) throw new Error(r.error);
    };
    await splitRow("2026-03-02", "SQUARE INC DES:SQ0302", [["4000", 900], ["2100", 100]]);
    await splitRow("2026-03-03", "SQ SETTLE 0303", [["4000", 900], ["2600", 5000]]);
    await row2("2026-07-02", "SQ SETTLE 0702", 520, "4000");
    const shutOld = await moveToClearing(rdb, square, (await toolBank(rdb, square))!.rows.filter((r) => !r.outside).map((r) => r.lineId));
    const onSquare = (await rdb.categoryRule.findMany({ where: { account: { name: "Square Clearing" } } })).map((r) => r.matchKey);
    check("neither an uncategorized deposit in a closed year nor one split with sales tax stops the rule; one split with a loan does", shutOld.ok && shutOld.moved === 2 && onSquare.length === 1 && /^square inc/.test(onSquare[0]), [shutOld, onSquare]);
    const one = await rdb.journalEntry.findFirstOrThrow({ where: { clientReference: { startsWith: "tool:square:" } } });
    await reverseEntry(rdb, one.id);
    const off = await removeToolEntries(rdb, square, day("2026-07-01"), day("2026-07-31"));
    check("an entry reversed by hand doesn't keep a removed import's rule", off.ok && off.reversed === 1 && off.forgot === 1, off);

    const toasts = KNOWN.find((k) => k.id === "toast")!.file;
    await importToolFile(rdb, tool("toast"), input(toasts), true);
    const refunded = await importToolFile(rdb, tool("toast"), input(toasts.replace("7/5/26 9:00 AM,10.00,2.00", "7/9/26 9:00 AM,15.00,2.00")), true);
    check("a refund that changed and moved names the day it is booked on", !refunded.ok && /from 2026-07-05 to 2026-07-05/.test(refunded.error), refunded);

    console.log("\n— database: refusals —");
    const short = await importToolFile(db, hcp, input(PAYMENTS.replace("219.15", "218.15").replace(/1001/g, "2001")), true);
    check("a file that doesn't add up writes nothing", !short.ok && /add up/.test(short.error) && (await db.journalEntry.count({ where: { reversesId: null } })) === 5, short);
    const beside = await withSyncLock(db, () => importToolFile(db, hcp, input(longer), true));
    check("an import beside a sync is refused", !beside.busy && !beside.value.ok && /another import/.test(beside.value.error));
    const ahead = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const future = await importToolFile(db, hcp, input(csv("Date,Amount", `${ahead},10.00`)), true);
    check("a sale dated ahead is refused", !future.ok && /future/.test(future.error), future);
    const expense = await db.account.findFirstOrThrow({ where: { type: "EXPENSE" } });
    check("sales can only go to an income account", !(await importToolFile(db, hcp, { ...input(longer), intoId: expense.id }, false)).ok);
    const picked = await importToolFile(db, hcp, { ...input(longer.replace("07/08/2026,1004", "07/08/2026,1006")), intoId: catering.id }, false);
    check("…the one picked is used", picked.ok && picked.accounts.some((a) => a.slot === "sales" && a.code === "4020"), picked);
    check("a PDF is told to be exported as CSV", await importToolFile(db, hcp, input("%PDF-1.4", "report.pdf"), false).then((r) => !r.ok && /Export it as CSV/.test(r.error)));
    check("the books are closed", (await closeBooks(db, day("2026-07-31"))).ok);
    const closed = await importToolFile(db, hcp, input(longer.replace("7.20,0.00,-3.12,94.08", "7.20,5.00,-3.12,99.08").replace("07/08/2026,1004", "07/08/2026,1007")), true);
    check("nothing new goes into closed books", !closed.ok && /closed/i.test(closed.error), closed);
    check("…nor comes out of them", await removeToolEntries(db, hcp, day("2026-07-01"), day("2026-07-31")).then((r) => !r.ok && /closed/i.test(r.error)));
    const past = await importToolFile(db, hcp, input(longer.replace("7.20,0.00,-3.12,94.08", "7.20,5.00,-3.12,99.08").replace("Total,", "08/01/2026,1010,Eve Ruiz,Credit Card,Paid,10.00,0.00,0.80,0.00,-0.50,10.30\r\nTotal,")), true);
    check("…but a file whose closed days are already in adds what comes after", past.ok && past.entries === 1, past);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(pure)
  .then(knownExports)
  .then(payroll)
  .then(withDatabase)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
