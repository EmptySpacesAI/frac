// Moving in from QuickBooks Online: reading the Journal and Account List
// reports it exports (.xlsx or .csv), planning which account each line books
// to, and writing the entries.
//
//   pnpm run verify:quickbooks
//
// The fixtures follow QuickBooks' own report layout as its PDFs print it (title
// lines, a header row, the date only on a transaction's first line, a total
// line per transaction, a blank row, TOTAL, a timestamp) — no real export is
// public, so the reader is also held to the variants it must tolerate. Reading
// and planning are pure and run in CI's `check`; the import needs a local
// database (CI's db-check has one). Workspaces are deleted afterwards.
import { local } from "./kit";
import { xlsx, zip } from "./xlsxFile";
import { accountKey, changedSince, planQboImport, readQboAccountList, readQboJournal, type ExistingAccount } from "@/lib/quickbooks";
import { Dates1904, excelSerialDay, looksLikeXlsx, NotASpreadsheet, readXlsx } from "@/lib/xlsx";
import { parseCsv } from "@/lib/csvImport";
import { isCardCode, isLongTermLiability, isRevenueCode } from "@/lib/accounts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

// The Journal as QuickBooks' classic report prints it.
const JOURNAL_CSV = [
  `Craig's Design and Landscaping Services`,
  `Journal`,
  `"July 1-15, 2024"`,
  ``,
  `Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit`,
  `07/02/2024,Invoice,1021,Amy's Bird Sanctuary,,Accounts Receivable (A/R),$459.00,`,
  `,,,,2 cubic ft. bag,Landscaping Services:Job Materials:Plants and Soil,,$150.00`,
  `,,,,Rock Fountain,Landscaping Services:Job Materials:Fountains and Garden Lighting,,$275.00`,
  `,,,,,Board of Equalization Payable,,$34.00`,
  `,,,,,,$459.00,$459.00`,
  ``,
  `07/05/2024,Payment,,Amy's Bird Sanctuary,,Checking,$459.00,`,
  `,,,,,Accounts Receivable (A/R),,$459.00`,
  `,,,,Created by QB Online to link credits to charges.,,$0.00,`,
  `,,,,,,$459.00,$459.00`,
  ``,
  `07/09/2024,Bill Payment (Check),45,Tim Philip Masonry,,Accounts Payable (A/P),"$1,666.00",`,
  `,,,,,Checking,,"$1,666.00"`,
  `,,,,,,"$1,666.00","$1,666.00"`,
  ``,
  `07/12/2024,Cash Expense,,Chin's Gas and Oil,Fuel,Automobile:Fuel,$52.14,`,
  `,,,,,Mastercard,,$52.14`,
  `,,,,,,$52.14,$52.14`,
  ``,
  `TOTAL,,,,,,"$2,636.14","$2,636.14"`,
  ``,
  `"Monday, August 19, 2024 03:05 PM GMT-05:00"`,
].join("\r\n");

const ACCOUNTS_CSV = [
  `Craig's Design and Landscaping Services`,
  `Account List`,
  ``,
  `Full name,Type,Detail type,Description,Balance`,
  `Checking,Bank,Checking,,"1,201.00"`,
  `Accounts Receivable (A/R),Accounts receivable (A/R),Accounts Receivable (A/R),,0.00`,
  `Truck,Fixed Assets,Vehicles,The delivery truck,0.00`,
  `Accounts Payable (A/P),Accounts payable (A/P),Accounts Payable (A/P),,0.00`,
  `Mastercard,Credit Card,Credit Card,,52.14`,
  `Board of Equalization Payable,Other Current Liabilities,Sales Tax Payable,,34.00`,
  `Notes Payable,Long Term Liabilities,Notes Payable,,0.00`,
  `Opening Balance Equity,Equity,Opening Balance Equity,,0.00`,
  `Retained Earnings,Equity,Retained Earnings,,0.00`,
  `Landscaping Services:Job Materials:Plants and Soil,Income,Sales of Product Income,,`,
  `Landscaping Services:Job Materials:Fountains and Garden Lighting,Income,Sales of Product Income,,`,
  `Automobile:Fuel,Expenses,Auto,,`,
  `Cost of Goods Sold,Cost of Goods Sold,Supplies & Materials - COGS,,`,
  `Penalties,Other Expense,Penalties & Settlements,,`,
  `Crypto Wallet,Digital Assets,Wallet,,`,
].join("\r\n");

// What every company here starts with, as far as the planner cares.
const CHART: ExistingAccount[] = [
  { id: "a-3900", code: "3900", name: "Retained Earnings", type: "EQUITY", isArchived: false },
  { id: "a-3950", code: "3950", name: "Opening Balance Equity", type: "EQUITY", isArchived: false },
  { id: "a-4000", code: "4000", name: "Sales", type: "INCOME", isArchived: false },
  { id: "a-5000", code: "5000", name: "Software & Subscriptions", type: "EXPENSE", isArchived: false },
  { id: "a-2000", code: "2100", name: "Sales Tax Payable", type: "LIABILITY", isArchived: false },
];

function pure() {
  console.log("\n— an .xlsx file, read without a library —");
  const grid: Array<Array<string | number>> = [["Tom & Jerry's <LLC>"], [], ["Date", "", "Debit"], [45475, "", 1234.5], ["", "x"]];
  for (const deflate of [true, false]) {
    const rows = readXlsx(xlsx(grid, deflate));
    check(
      `${deflate ? "deflated" : "stored"}: strings, numbers, empty cells and a skipped row come back where they were`,
      looksLikeXlsx(xlsx(grid, deflate)) && rows.length === 5 && rows[0][0] === "Tom & Jerry's <LLC>" && rows[1].length === 0 && rows[2].join("|") === "Date||Debit" && rows[3].join("|") === "45475||1234.5" && rows[4].join("|") === "|x",
      JSON.stringify(rows)
    );
  }
  check("the first sheet is found through the workbook, whatever its file is called", readXlsx(xlsx([["only"]]))[0][0] === "only");
  const inline = zip({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row><c t="inlineStr"><is><r><t>Rich </t></r><r><t>text</t></r></is></c><c t="str"><f>A1</f><v>cached &amp; kept</v></c><c/></row></sheetData></worksheet>` }, true);
  check("inline and rich strings, and a formula's cached value", readXlsx(inline)[0].join("|") === "Rich text|cached & kept", JSON.stringify(readXlsx(inline)));
  const notOne = [new TextEncoder().encode("Date,Account\n"), new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26])];
  check("a CSV isn't taken for one, and a broken ZIP is refused, not thrown as a crash", !looksLikeXlsx(notOne[0]) && (() => { try { readXlsx(notOne[1]); return false; } catch (e) { return e instanceof NotASpreadsheet; } })());
  const selfClosing = zip(
    {
      "xl/sharedStrings.xml": `<sst><si><t>a</t></si><si/><si><t>b</t></si><si><r><t/></r><r><t>c</t></r></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2" ht="5"/><row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" t="s"><v>3</v></c></row></sheetData></worksheet>`,
    },
    true
  );
  check("an empty string, row or run that closes itself doesn't take the next one's place", JSON.stringify(readXlsx(selfClosing)) === JSON.stringify([["a"], [], ["b", "c"]]), JSON.stringify(readXlsx(selfClosing)));
  const refused = (bytes: Uint8Array) => { try { readXlsx(bytes); return false; } catch (e) { return e instanceof NotASpreadsheet; } };
  const bloated = (deflate: boolean) => zip({ "xl/workbook.xml": " ".repeat(1024 * 1024 + 1), "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>` }, deflate);
  check("a part that unpacks past its ceiling is refused, deflated or stored", refused(bloated(true)) && refused(bloated(false)));
  // 2 MB of tags that never close, and a cell far past the last column: read in one pass, or not at all — never for minutes.
  const started = Date.now();
  const farRight = (rows: number) => zip({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${'<row><c r="XFD1"><v>1</v></c></row>'.repeat(rows)}</sheetData></worksheet>` }, true);
  const before = process.memoryUsage().heapUsed;
  let wide = "read it";
  try {
    readXlsx(farRight(20_000));
  } catch (e) {
    wide = e instanceof NotASpreadsheet ? "refused" : String(e);
  }
  check("a cell at the last column of thousands of rows is refused, not filled out to", wide === "refused" && process.memoryUsage().heapUsed - before < 400 * 1024 * 1024, wide);
  check("…and one or two such rows are read", readXlsx(farRight(2))[1][16_383] === "1");
  const unclosed = readXlsx(zip({ "xl/sharedStrings.xml": `<sst>${"<si><t>".repeat(100_000)}</sst>`, "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="ZZZZZZZ1"><v>9</v></c><c r="B1"><v>1</v></c></row>${"<row><c><v>".repeat(200_000)}</sheetData></worksheet>` }, true));
  check("tags left open and a column past the sheet's last don't hold the server", JSON.stringify(unclosed) === JSON.stringify([["", "1"]]) && Date.now() - started < 5_000, `${Date.now() - started} ms ${JSON.stringify(unclosed).slice(0, 80)}`);
  check("a spreadsheet's serial day is its date; other numbers aren't dates", excelSerialDay("45475")?.toISOString().slice(0, 10) === "2024-07-02" && excelSerialDay("45475.5")?.toISOString().slice(0, 10) === "2024-07-02" && excelSerialDay("459") === null && excelSerialDay("1021") === null && excelSerialDay("07/02/2024") === null);

  console.log("\n— the Journal report —");
  const j = readQboJournal(parseCsv(JOURNAL_CSV));
  check("four transactions, each with QuickBooks' own lines", j.ok && j.entries.length === 4 && j.entries.map((e) => e.lines.length).join() === "4,2,2,2" && j.totalCents === 263_614, JSON.stringify(j));
  if (j.ok) {
    const [invoice, payment, , expense] = j.entries;
    check("the date, type, number and name are read from a transaction's first line", invoice.date.toISOString().slice(0, 10) === "2024-07-02" && invoice.type === "Invoice" && invoice.num === "1021" && invoice.name === "Amy's Bird Sanctuary");
    check("a line keeps its account's full name, its side and its memo", invoice.lines[0].account === "Accounts Receivable (A/R)" && invoice.lines[0].debitCents === 45_900 && invoice.lines[1].account === "Landscaping Services:Job Materials:Plants and Soil" && invoice.lines[1].creditCents === 15_000 && invoice.lines[1].memo === "2 cubic ft. bag" && expense.lines[0].memo === "Fuel");
    check("a transaction's own total line and QuickBooks' $0.00 linking line are not lines", payment.lines.length === 2 && payment.lines.every((l) => l.account !== ""));
  }
  const modern = readQboJournal([
    ["", "Journal"],
    [],
    ["", "Transaction date", "Transaction type", "Num", "Name", "Memo/Description", "Account full name", "Debit", "Credit"],
    ["", "45475", "Journal Entry", "7", "", "Depreciation", "Depreciation Expense", "145.12", ""],
    ["", "", "", "", "", "", "Truck:Accumulated Depreciation", "", "145.12000000000001"],
    ["", "", "", "", "", "", "", "145.12", "145.12"],
    ["", "45476", "Refund", "", "Acme", "", "Checking", "-20", ""],
    ["", "", "", "", "", "", "Sales", "", "-20"],
    ["TOTAL", "", "", "", "", "", "", "125.12", "125.12"],
  ]);
  check(
    "renamed columns, a leading blank column, date cells and numbers as a spreadsheet stores them",
    modern.ok && modern.entries.length === 2 && modern.entries[0].date.toISOString().slice(0, 10) === "2024-07-02" && modern.entries[0].lines[1].creditCents === 14_512,
    JSON.stringify(modern)
  );
  check("a negative debit is a credit, and the report's TOTAL is its column added up, negatives and all", modern.ok && modern.entries[1].lines[0].creditCents === 2_000 && modern.entries[1].lines[1].debitCents === 2_000 && modern.totalCents === 12_512);
  const uncomputed = (total: string) => readQboJournal(parseCsv(JOURNAL_CSV.replace(`TOTAL,,,,,,"$2,636.14","$2,636.14"`, `TOTAL,,,,,,${total},${total}`)));
  check("a TOTAL the spreadsheet never computed, empty or 0, is no total to hold the lines to", uncomputed("").ok && uncomputed("0").ok && !uncomputed("$1.00").ok);
  const totalPayee = readQboJournal(parseCsv(JOURNAL_CSV.replace(`Chin's Gas and Oil,Fuel,`, `Total,Total,`)));
  check("a payee or a memo that says Total is a line, not the report's end", totalPayee.ok && totalPayee.entries.length === 4 && totalPayee.entries[3].name === "Total" && totalPayee.totalCents === 263_614, JSON.stringify(totalPayee));
  const viaXlsx = readQboJournal(readXlsx(xlsx(parseCsv(JOURNAL_CSV))));
  check("the same report as .xlsx reads the same", viaXlsx.ok && j.ok && JSON.stringify(viaXlsx.entries) === JSON.stringify(j.entries));
  const lopsided = readQboJournal(parseCsv(JOURNAL_CSV.replace(`Mastercard,,$52.14`, `Mastercard,,$50.00`)));
  check("an entry that doesn't balance refuses the whole file, saying which", !lopsided.ok && /nothing was imported/.test(lopsided.error) && /2024-07-12 Cash Expense/.test(lopsided.problems?.[0] ?? ""), JSON.stringify(lopsided));
  const cut = readQboJournal(parseCsv(JOURNAL_CSV.replace(/07\/09\/2024[\s\S]*?\r\n\r\n/, "")));
  check("a file whose lines don't add up to its own TOTAL is refused", !cut.ok && /cut short or changed/.test(cut.error), JSON.stringify(cut));
  const junk = readQboJournal(parseCsv(JOURNAL_CSV.replace(`"$1,666.00",\r\n`, `lots,\r\n`)));
  check("an amount that isn't money is a problem, not a zero", !junk.ok && /isn't an amount/.test(junk.problems?.[0] ?? ""), JSON.stringify(junk));
  const notJournal = readQboJournal(parseCsv("Date,Description,Amount\n2026-01-01,Coffee,-4.50\n"));
  check("a bank statement isn't a Journal, and is told how to get one", !notJournal.ok && /search for Journal/.test(notJournal.error));

  console.log("\n— the Account List report —");
  const list = readQboAccountList(parseCsv(ACCOUNTS_CSV));
  const kindOf = (name: string) => (list.ok ? list.accounts.find((a) => a.name === name)?.kind : undefined);
  check("each QuickBooks type is an account type here, however it is capitalised", list.ok && list.accounts.length === 14 && kindOf("Checking")?.cash === true && kindOf("Accounts Receivable (A/R)")?.type === "ASSET" && kindOf("Mastercard")?.type === "LIABILITY" && kindOf("Notes Payable")?.band === "longTermLiability" && kindOf("Cost of Goods Sold")?.band === "cogs" && kindOf("Penalties")?.type === "EXPENSE" && kindOf("Truck")?.band === "fixedAsset", JSON.stringify(list));
  check("a type it doesn't know is reported, not guessed at", list.ok && list.unknownTypes.join() === "Digital Assets");
  check("a Journal isn't an Account List", !readQboAccountList(parseCsv(JOURNAL_CSV)).ok);

  console.log("\n— which account each line books to —");
  if (!j.ok || !list.ok) return check("the fixtures read", false);
  const plan = planQboImport(j.entries, list.accounts, CHART);
  const of = (name: string) => (plan.ok ? plan.accounts.find((a) => a.qboName === name) : undefined);
  check("every account in the Journal is planned once", plan.ok && plan.accounts.length === 8, JSON.stringify(plan));
  check("a bank is a cash account in the bank range", of("Checking")?.use === null && of("Checking")?.code === "1100" && (of("Checking") as { isCash?: boolean }).isCash === true);
  check("receivables, payables, a card and sales tax get codes in their own ranges", of("Accounts Receivable (A/R)")?.code === "1300" && of("Board of Equalization Payable")?.code === "2101" && of("Accounts Payable (A/P)")?.code === "2102" && of("Mastercard")?.code === "2030" && isCardCode("2030") && !isCardCode("2101"), JSON.stringify(plan.ok && plan.accounts.map((a) => [a.qboName, a.code])));
  check("a sub-account keeps its full name, readable", of("Automobile:Fuel")?.name === "Automobile: Fuel" && of("Automobile:Fuel")?.code === "5001" && of("Landscaping Services:Job Materials:Plants and Soil")?.code === "4001");
  check("codes the books keep for themselves are never handed out", plan.ok && plan.accounts.every((a) => a.use !== null || !["4000", "5000", "2600", "3900"].includes(a.code)));
  const numbered = planQboImport(j.entries, list.accounts.map((a) => (a.name === "Checking" ? { ...a, number: "1150" } : a.name === "Mastercard" ? { ...a, number: "4100" } : a.name === "Automobile:Fuel" ? { ...a, number: "6900" } : a)), CHART);
  const numberedCode = (name: string) => (numbered.ok ? numbered.accounts.find((a) => a.qboName === name)?.code : undefined);
  check("QuickBooks' own account number is kept when it is four digits of the right kind and free", numberedCode("Checking") === "1150" && numberedCode("Mastercard") === "2030" && numberedCode("Automobile:Fuel") === "5001", `${numberedCode("Checking")} ${numberedCode("Mastercard")} ${numberedCode("Automobile:Fuel")}`);
  const owed = [{ date: new Date("2024-01-01"), type: "Journal Entry", num: "2", name: "", row: 6, lines: [{ account: "Notes Payable", memo: "", debitCents: 0, creditCents: 100 }, { account: "Board of Equalization Payable", memo: "", debitCents: 100, creditCents: 0 }] }];
  const owedCodes = (notes: string, tax: string) => {
    const p = planQboImport(owed, list.accounts.map((a) => (a.name === "Notes Payable" ? { ...a, number: notes } : a.name === "Board of Equalization Payable" ? { ...a, number: tax } : a)), CHART);
    return p.ok ? p.accounts.map((a) => a.code).join() : "refused";
  };
  check("…but not where the number would say long-term of a current liability, or current of a loan", owedCodes("2700", "2550") === "2500,2101" && owedCodes("2520", "2210") === "2520,2210", `${owedCodes("2700", "2550")} ${owedCodes("2520", "2210")}`);
  const earned = [{ date: new Date("2024-01-01"), type: "Deposit", num: "", name: "", row: 6, lines: [{ account: "Checking", memo: "", debitCents: 300, creditCents: 0 }, { account: "Interest Earned", memo: "", debitCents: 0, creditCents: 100 }, { account: "Consulting", memo: "", debitCents: 0, creditCents: 200 }] }];
  const incomeKind = (type: string) => { const r = readQboAccountList([["Account", "Type"], ["x", type]]); return r.ok ? r.accounts[0].kind : undefined; };
  const earnedCodes = (interest: string, consulting: string) => {
    const p = planQboImport(earned, [...list.accounts, { name: "Interest Earned", kind: incomeKind("Other Income")!, description: "", number: interest }, { name: "Consulting", kind: incomeKind("Income")!, description: "", number: consulting }], CHART);
    return p.ok ? p.accounts.filter((a) => a.qboName !== "Checking").map((a) => a.code).join() : "refused";
  };
  check("other income stays out of the sales range the revenue figure reads, and sales stay in it", earnedCodes("", "") === "4200,4001" && earnedCodes("4050", "4500") === "4200,4001" && earnedCodes("4300", "4060") === "4300,4060" && !isRevenueCode("4200") && isRevenueCode("4001"), `${earnedCodes("", "")} ${earnedCodes("4050", "4500")} ${earnedCodes("4300", "4060")}`);
  const longName = "Cost of Goods Sold:Subcontractors and Outside Services:Landscaping Subcontractors for Commercial Properties";
  const longList = [...list.accounts, { ...list.accounts.find((a) => a.name === "Cost of Goods Sold")!, name: longName }];
  const longEntry = [{ date: new Date("2024-01-01"), type: "Bill", num: "3", name: "", row: 6, lines: [{ account: longName, memo: "", debitCents: 100, creditCents: 0 }, { account: "Retained Earnings", memo: "", debitCents: 0, creditCents: 100 }] }];
  const longFirst = planQboImport(longEntry, longList, CHART);
  const longMade = longFirst.ok ? longFirst.accounts.find((a) => a.qboName === longName) : undefined;
  const longAgain = planQboImport(longEntry, longList, [...CHART, { id: "a-long", code: longMade?.code ?? "", name: longMade?.name ?? "", type: "EXPENSE", isArchived: false }]);
  check(
    "a name past the chart's 80 characters keeps its end, and is found under it the next time",
    longMade?.use === null && longMade.name.length <= 80 && longMade.name.endsWith("Landscaping Subcontractors for Commercial Properties") && longAgain.ok && longAgain.accounts.find((a) => a.qboName === longName)?.use === "a-long",
    JSON.stringify([longMade, longAgain])
  );
  const re = planQboImport(
    [{ date: new Date("2024-01-01"), type: "Journal Entry", num: "1", name: "", row: 6, lines: [{ account: "Checking", memo: "", debitCents: 100, creditCents: 0 }, { account: "retained  earnings", memo: "", debitCents: 0, creditCents: 100 }] }],
    list.accounts,
    [...CHART, { id: "a-own", code: "1110", name: "checking", type: "ASSET", isArchived: false }, { id: "a-old", code: "1120", name: "Checking", type: "ASSET", isArchived: true }]
  );
  check("an account already on the chart by name is used, and Retained Earnings is 3900", re.ok && re.accounts.find((a) => a.qboName === "Checking")?.use === "a-own" && re.accounts.find((a) => accountKey(a.qboName) === "retained earnings")?.use === "a-3900", JSON.stringify(re));
  const sameNameOtherKind = planQboImport(j.entries, list.accounts, [...CHART, { id: "a-x", code: "5400", name: "Checking", type: "EXPENSE", isArchived: false }]);
  check("…but not one of another kind under the same name", sameNameOtherKind.ok && sameNameOtherKind.accounts.find((a) => a.qboName === "Checking")?.use === null);
  const noList = planQboImport(j.entries, [], CHART);
  check("without the Account List an unknown account is refused by name, with what to do about one QuickBooks deleted", !noList.ok && /Account List/.test(noList.error) && /deleted or made inactive/.test(noList.error) && (noList.problems ?? []).includes("Checking"), JSON.stringify(noList));
  const leaves = planQboImport(j.entries, list.accounts.map((a) => ({ ...a, name: a.name.split(":").pop()! })), CHART);
  check("an Account List that names sub-accounts alone still types them", leaves.ok && leaves.accounts.find((a) => a.qboName === "Automobile:Fuel")?.use === null);
  const twice = planQboImport([...j.entries, j.entries[3]], list.accounts, CHART);
  const again = planQboImport(j.entries, list.accounts, CHART);
  check("an entry's reference is the same on every read, and two identical entries get two", plan.ok && again.ok && twice.ok && plan.entries.map((e) => e.reference).join() === again.entries.map((e) => e.reference).join() && new Set(twice.entries.map((e) => e.reference)).size === 5 && twice.entries[4].reference === `${twice.entries[3].reference}:1` && /^qbo:[0-9a-f]{32}$/.test(plan.entries[0].reference));
  check("long-term liabilities land where the balance sheet reads them as long-term", isLongTermLiability("2500") && isLongTermLiability("2501") && isLongTermLiability("2599") && !isLongTermLiability("2600") && !isLongTermLiability("2499"));

  console.log("\n— a ledger changed in the old books since it was imported —");
  const entry = (day: string, type: string, num: string, cents: number, row: number) => ({ date: new Date(day), type, num, name: "", row, lines: [{ account: "Checking", memo: "", debitCents: cents, creditCents: 0 }, { account: "Sales", memo: "", debitCents: 0, creditCents: cents }] });
  const was = [
    { reference: "qbo:a", date: new Date("2024-07-02"), memo: "Invoice #1021 Amy's Bird Sanctuary" },
    { reference: "qbo:b", date: new Date("2024-07-03"), memo: "Expense Hicks Hardware" },
    { reference: "qbo:c", date: new Date("2024-07-04"), memo: "Invoice #10" },
  ];
  const same = changedSince([entry("2024-07-09", "Invoice", "1030", 500, 9)], new Set(["qbo:a", "qbo:b", "qbo:c", "qbo:new"]), was);
  check("a longer ledger whose earlier entries are as they were has nothing gone", same.gone.length === 0 && same.changed.length === 0);
  const corrected = changedSince([entry("2024-07-02", "Invoice", "1021", 9900, 4), entry("2024-07-04", "Invoice", "101", 100, 8)], new Set(["qbo:b", "qbo:a2", "qbo:c2"]), was);
  check(
    "an entry corrected at the source is gone as it was, and paired with what it is now by its day, type and number",
    corrected.gone.map((g) => g.reference).join() === "qbo:a,qbo:c" && corrected.changed.length === 1 && corrected.changed[0].was.reference === "qbo:a" && corrected.changed[0].now.row === 4,
    JSON.stringify(corrected)
  );
  const deleted = changedSince([entry("2024-07-09", "Invoice", "1030", 500, 9)], new Set(["qbo:a", "qbo:c", "qbo:new"]), was);
  check("one deleted at the source is gone, with nothing to pair it with", deleted.gone.length === 1 && deleted.gone[0].reference === "qbo:b" && deleted.changed.length === 0);
  const twoOfANumber = changedSince([entry("2024-07-02", "Invoice", "1021", 1, 4), entry("2024-07-02", "Invoice", "1021", 2, 6)], new Set<string>(), [was[0], { ...was[0], reference: "qbo:a-again" }]);
  check("two of the same day and number pair one to one", twoOfANumber.changed.length === 2 && twoOfANumber.changed[0].now !== twoOfANumber.changed[1].now);

  console.log("\n— accounts that can't be told apart —");
  const tail = "Subcontractors and Outside Services:Landscaping Subcontractors for Commercial Properties in the Northern District";
  const odd = readQboAccountList([["Account", "Type"], ["Checking", "Bank"], [`Alpha:${tail}`, "Expenses"], [`Beta:${tail}`, "Expenses"], ["Liabilities:Taxes", "Other Current Liabilities"]]);
  const spend = (account: string, row: number) => ({ date: new Date("2024-01-01"), type: "Bill", num: "3", name: "", row, lines: [{ account, memo: "", debitCents: 100, creditCents: 0 }, { account: "Checking", memo: "", debitCents: 0, creditCents: 100 }] });
  const merged = odd.ok ? planQboImport([spend(`Alpha:${tail}`, 2), spend(`Beta:${tail}`, 5)], odd.accounts, []) : null;
  check("two long names that would shorten to one account are refused by name, not merged", !!merged && !merged.ok && /shorten to the same name/.test(merged.error) && (merged.problems ?? []).length === 2, JSON.stringify(merged));
  const lent = odd.ok ? planQboImport([spend("Payroll:Taxes", 2)], odd.accounts, []) : null;
  check("an account off the list isn't lent the kind of one listed under another parent", !!lent && !lent.ok && (lent.problems ?? []).includes("Payroll:Taxes"), JSON.stringify(lent));
  const types = readQboAccountList([["Account", "Type"], ["Odd", "constructor"], ["Checking", "Bank"]]);
  check("a type spelled like something every object has is an unknown type, not a crash", types.ok && types.accounts.length === 1 && types.unknownTypes.join() === "constructor", JSON.stringify(types));

  console.log("\n— workbooks —");
  const sheetOf = (cells: string[][]) => `<worksheet><sheetData>${cells.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`;
  const workbook = (pr: string) =>
    zip(
      {
        "xl/workbook.xml": `<workbook>${pr}<sheets><sheet name="Cover" sheetId="1" r:id="rId1"/><sheet name="Journal" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
        "xl/worksheets/sheet1.xml": sheetOf([["Exported for the accountant"]]),
        "xl/worksheets/sheet2.xml": sheetOf([["Date", "Transaction Type", "Num"], ["07/02/2024", "Invoice", "1021"]]),
      },
      true
    );
  const isJournal = (rows: string[][]) => rows.some((r) => r.includes("Transaction Type"));
  check("the sheet that is asked for is read, not only the first", readXlsx(workbook(""), 100, 20, isJournal)[1]?.join("|") === "07/02/2024|Invoice|1021" && readXlsx(workbook(""), 100, 20)[0]?.[0] === "Exported for the accountant");
  check("…and the first, when no sheet is it", readXlsx(workbook(""), 100, 20, () => false)[0]?.[0] === "Exported for the accountant");
  const refused1904 = (pr: string) => {
    try {
      readXlsx(workbook(pr), 100, 20);
      return false;
    } catch (e) {
      return e instanceof Dates1904;
    }
  };
  check("a workbook kept in the 1904 date system is refused, as its dates would be four years out", refused1904(`<workbookPr date1904="1"/>`) && refused1904(`<workbookPr date1904="true"/>`) && !refused1904(`<workbookPr date1904="0"/>`));
}

const SLUG = "zz-quickbooks-verify";
const OWNER = "zz-quickbooks-verify@example.invalid";

const j0 = readQboJournal(parseCsv(JOURNAL_CSV)) as Extract<ReturnType<typeof readQboJournal>, { ok: true }>;
const list0 = readQboAccountList(parseCsv(ACCOUNTS_CSV)) as Extract<ReturnType<typeof readQboAccountList>, { ok: true }>;

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:quickbooks");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { importQuickbooks } = await import("@/lib/quickbooksImport");
  const { balanceSheet, trialBalance } = await import("@/lib/reports");
  const { closeBooks } = await import("@/lib/lock");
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
  const bytes = (s: string) => new TextEncoder().encode(s);
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify QuickBooks", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "TRADES" } });
    const db = workspaceDb(ws.id);
    const files = { journal: { name: "Journal.csv", bytes: bytes(JOURNAL_CSV) }, accounts: { name: "Account List.csv", bytes: bytes(ACCOUNTS_CSV) } };
    const accountsBefore = await db.account.count();

    console.log("\n— database: checking the files first —");
    const preview = await importQuickbooks(db, files, false);
    check("the preview says what would come in", preview.ok && !preview.imported && preview.entries === 4 && preview.lines === 10 && preview.from === "2024-07-02" && preview.to === "2024-07-12" && preview.totalCents === 263_614 && preview.newAccounts.length === 8 && preview.unknownTypes.join() === "Digital Assets", JSON.stringify(preview));
    check("…and writes nothing", (await db.account.count()) === accountsBefore && (await db.journalEntry.count()) === 0);

    console.log("\n— database: the import —");
    const done = await importQuickbooks(db, { journal: { name: "Journal.xlsx", bytes: xlsx(parseCsv(JOURNAL_CSV)) }, accounts: files.accounts }, true);
    check("the .xlsx imports what the preview of the CSV promised", done.ok && done.imported && done.entries === 4 && done.newAccounts.length === 8, JSON.stringify(done));
    const tb = await trialBalance(db, endOfDay(new Date("2024-12-31")));
    check("the books balance, to the Journal's own total", tb.balanced && Number((await db.journalLine.aggregate({ _sum: { debitCents: true } }))._sum.debitCents) === 263_614);
    const checking = await db.account.findFirstOrThrow({ where: { name: "Checking" } });
    const checkingLines = await db.journalLine.aggregate({ where: { accountId: checking.id }, _sum: { debitCents: true, creditCents: true } });
    check("the bank is a cash account holding what QuickBooks had in it", checking.isCash && checking.code === "1100" && Number(checkingLines._sum.debitCents ?? 0) - Number(checkingLines._sum.creditCents ?? 0) === 45_900 - 166_600);
    const bs = await balanceSheet(db, endOfDay(new Date("2024-12-31")));
    check("the balance sheet has the receivable cleared, the payable paid down and the card owed", bs.balanced && bs.currentLiabilities.some((l) => l.name === "Mastercard" && l.amountCents === 5_214) && !bs.assets.some((a) => a.name === "Accounts Receivable (A/R)" && a.amountCents !== 0), JSON.stringify(bs.currentLiabilities));
    const invoice = await db.journalEntry.findFirstOrThrow({ where: { memo: { startsWith: "Invoice #1021" } }, include: { lines: true } });
    check("an entry keeps its date, what it was, and each line's memo", invoice.date.toISOString().slice(0, 10) === "2024-07-02" && invoice.memo === "Invoice #1021 Amy's Bird Sanctuary" && invoice.lines.some((l) => l.memo === "Rock Fountain") && /^qbo:/.test(invoice.clientReference ?? ""));

    console.log("\n— database: importing again —");
    const again = await importQuickbooks(db, files, true);
    check("the same Journal adds nothing", again.ok && again.entries === 0 && again.alreadyThere === 4 && again.newAccounts.length === 0 && (await db.journalEntry.count()) === 4, JSON.stringify(again));
    const longer = JOURNAL_CSV.replace(`TOTAL,,,,,,"$2,636.14","$2,636.14"`, [`07/20/2024,Expense,,Hicks Hardware,Paint,Automobile:Fuel,$10.00,`, `,,,,,Checking,,$10.00`, `,,,,,,$10.00,$10.00`, ``, `TOTAL,,,,,,"$2,646.14","$2,646.14"`].join("\r\n"));
    const more = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(longer) }, accounts: null }, true);
    check("a longer Journal adds only what is new, and needs no Account List for accounts already here", more.ok && more.entries === 1 && more.alreadyThere === 4 && more.newAccounts.length === 0 && (await db.journalEntry.count()) === 5, JSON.stringify(more));

    await db.account.updateMany({ where: { name: "Mastercard" }, data: { name: "Company card" } });
    const renamed = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(longer) }, accounts: null }, true);
    check("an account renamed since its entries came in is neither asked for nor made again", renamed.ok && renamed.entries === 0 && renamed.alreadyThere === 5 && renamed.newAccounts.length === 0 && (await db.account.count()) === accountsBefore + 8, JSON.stringify(renamed));

    console.log("\n— database: refusals —");
    const beside = await withSyncLock(db, () => importQuickbooks(db, files, true));
    check("an import beside a sync or another import is refused, not run a second time", !beside.busy && !beside.value.ok && /another import/.test(beside.value.error), JSON.stringify(beside));
    // One more transaction on the end of `longer`: its earlier ones stay as they were imported.
    const andOne = (day: string, account: string) => longer.replace(`TOTAL,,,,,,"$2,646.14","$2,646.14"`, [`${day},Expense,,Hicks Hardware,Paint,${account},$10.00,`, `,,,,,Checking,,$10.00`, `,,,,,,$10.00,$10.00`, ``, `TOTAL,,,,,,"$2,656.14","$2,656.14"`].join("\r\n"));
    const corrected = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(longer.replace(/\$10\.00/g, () => "$12.00").replace(/2,646\.14/g, "2,648.14")) }, accounts: null }, true);
    check(
      "a Journal with an entry corrected in QuickBooks since is refused naming it, not booked beside the first",
      !corrected.ok && /isn't in this file as it was/.test(corrected.error) && /reverse that entry/.test(corrected.error) && (corrected.problems ?? []).some((p) => /^2024-07-20 Expense Hicks Hardware/.test(p)) && (await db.journalEntry.count()) === 5,
      JSON.stringify(corrected)
    );
    const untyped = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(andOne("07/21/2024", "Shop Supplies")) }, accounts: null }, true);
    check("an account nobody typed is refused, and nothing of that file lands", !untyped.ok && (untyped.problems ?? []).includes("Shop Supplies") && (await db.journalEntry.count()) === 5, JSON.stringify(untyped));
    const closed = await closeBooks(db, new Date("2024-07-31"));
    const intoClosed = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(andOne("07/22/2024", "Automobile:Fuel")) }, accounts: null }, true);
    check("a Journal that reaches into closed books is refused", closed.ok && !intoClosed.ok && /closed/i.test(intoClosed.error) && (await db.journalEntry.count()) === 5, JSON.stringify(intoClosed));
    const later = longer.replace(`TOTAL,,,,,,"$2,646.14","$2,646.14"`, [`08/02/2024,Expense,,Hicks Hardware,Paint,Automobile:Fuel,$5.00,`, `,,,,,Checking,,$5.00`, `,,,,,,$5.00,$5.00`, ``, `TOTAL,,,,,,"$2,651.14","$2,651.14"`].join("\r\n"));
    const pastClose = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(later) }, accounts: null }, true);
    check("…but one whose closed months are already in adds what comes after the close", pastClose.ok && pastClose.entries === 1 && pastClose.alreadyThere === 5 && (await db.journalEntry.count()) === 6, JSON.stringify(pastClose));
    const ahead = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const postDated = await importQuickbooks(db, { journal: { name: "Journal.csv", bytes: bytes(later.replace("08/02/2024", ahead)) }, accounts: null }, true);
    check("a Journal with a transaction dated ahead says to end the report today", !postDated.ok && /end today/.test(postDated.error) && (await db.journalEntry.count()) === 6, JSON.stringify(postDated));
    const xls = await importQuickbooks(db, { journal: { name: "Journal.xls", bytes: bytes("\u00d0\u00cf\u0011\u00e0 not a csv") }, accounts: null }, false);
    check("an old .xls is told to be saved as .xlsx or CSV", !xls.ok && /\.xlsx or CSV/.test(xls.error), JSON.stringify(xls));

    console.log("\n— database: a bank connected afterwards —");
    const { statementsThrough, mercuryAccountsProblem } = await import("@/lib/syncMercury");
    const { MERCURY_CHECKING_CODE } = await import("@/lib/accounts");
    const { createJournalEntry } = await import("@/lib/journal");
    const lastOnChecking = (await db.journalEntry.findFirstOrThrow({ where: { lines: { some: { accountId: checking.id } } }, orderBy: { date: "desc" } })).date;
    check("a feed onto an imported bank carries on from the day after its last imported entry", (await statementsThrough(db, checking.id))?.getTime() === lastOnChecking.getTime());
    const merc = await db.account.create({ data: { code: MERCURY_CHECKING_CODE, name: "Mercury Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const fuel = await db.account.findFirstOrThrow({ where: { name: "Automobile: Fuel" } });
    await createJournalEntry({ date: new Date("2024-07-25"), memo: "Expense", clientReference: "qbo:00000000000000000000000000000001", lines: [{ accountId: fuel.id, debitCents: 700 }, { accountId: merc.id, creditCents: 700 }] }, db);
    check("Mercury may connect over imported history on 1070, and starts after it", (await mercuryAccountsProblem(db)) === null && (await statementsThrough(db, merc.id))?.toISOString().slice(0, 10) === "2024-07-25", String(await mercuryAccountsProblem(db)));
    await createJournalEntry({ date: new Date("2024-07-26"), memo: "typed by hand", lines: [{ accountId: fuel.id, debitCents: 100 }, { accountId: merc.id, creditCents: 100 }] }, db);
    check("…but still not over an entry typed by hand", /already has Mercury history/.test((await mercuryAccountsProblem(db)) ?? ""));
    const brexLike = planQboImport(j0.entries, list0.accounts, [...CHART, { id: "a-brex", code: "1010", name: "Checking", type: "ASSET", isArchived: false }]);
    check("an account a whole-history feed books to is never matched by name", brexLike.ok && brexLike.accounts.find((a) => a.qboName === "Checking")?.use === null);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(pure)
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
