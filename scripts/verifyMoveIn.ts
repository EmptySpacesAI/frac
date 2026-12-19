// Moving in from QuickBooks Desktop and from GnuCash: Desktop's .iif (its
// chart of accounts, and transactions another program wrote), and GnuCash's
// own book file. verify:quickbooks covers the Journal report and the plan they
// all share.
//
//   pnpm run verify:movein
//
// The readers are pure and run in CI's `check`; the imports need a local
// database (CI's db-check has one). Workspaces are deleted afterwards.
//
// The files below are written here, in the shapes of the real ones the readers
// were checked against on 2026-12-19: Intuit's IIF Import Kit (the list file
// QuickBooks exported and its transaction examples) and GnuCash's own example
// books. Those were not copied in.
import { gzipSync } from "node:zlib";
import { parseCsv } from "@/lib/csvImport";
import { readGnucash } from "@/lib/gnucash";
import { looksLikeIif, readIif } from "@/lib/iif";
import { planQboImport, readQboJournal } from "@/lib/quickbooks";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}
const bytes = (s: string) => new TextEncoder().encode(s);
const iif = (rows: string[][]) => rows.map((r) => r.join("\t")).join("\r\n") + "\r\n";

// As QuickBooks Desktop exports its chart of accounts: REFNUM and TIMESTAMP
// first, a quoted balance with a comma, sub-accounts by colon, and the
// non-posting accounts it keeps for estimates and purchase orders.
const LIST_IIF = iif([
  ["!HDR", "PROD", "VER", "REL", "IIFVER", "DATE", "TIME", "ACCNTNT", "ACCNTNTSPLITTIME"],
  ["HDR", "QuickBooks Pro", "Version 16.0D", "Release R1P", "1", "2026-12-19", "1766100000", "N", "0"],
  ["!ACCNT", "NAME", "REFNUM", "TIMESTAMP", "ACCNTTYPE", "OBAMOUNT", "DESC", "ACCNUM", "SCD", "BANKNUM", "EXTRA", "HIDDEN", "DELCOUNT", "USEID"],
  ["ACCNT", "Checking", "11", "1154540144", "BANK", '"9,600.25"', "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Accounts Receivable", "3", "1154540144", "AR", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Truck", "4", "1154540144", "FIXASSET", "0", "The delivery truck", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Accounts Payable", "5", "1154540144", "AP", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Credit Card", "12", "1154540196", "CCARD", "-542", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Payroll Liabilities", "2", "1154539961", "OCLIAB", "0", "", "2100", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Truck Loan", "6", "1154539961", "LTLIAB", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Owner's Equity:Owner's Contribution", "19", "1154540254", "EQUITY", '"-10,000.00"', "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Income Account", "7", "1154540002", "INC", "-80", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Interest Earned", "8", "1154540002", "EXINC", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Materials", "9", "1154540002", "COGS", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Utilities:Water", "17", "1154540246", "EXP", "59.25", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Penalties", "18", "1154540246", "EXEXP", "0", "", "", "0", "", "", "N", "0", "N"],
  ["ACCNT", "Estimates", "9", "1154540028", "NONPOSTING", "0", "", "4", "0", "", "ESTIMATE", "N", "0", "N"],
  ["ACCNT", "Mystery", "30", "1154540028", "HOLOGRAM", "0", "", "", "0", "", "", "N", "0", "N"],
  ["!CLASS", "NAME", "REFNUM", "TIMESTAMP", "HIDDEN", "DELCOUNT"],
  ["CLASS", "Class Name", "2", "1154540261", "N", "0"],
]);

// As a program that writes transactions for QuickBooks to import does.
const TRNS_HEAD = [
  ["!TRNS", "TRNSID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "CLASS", "AMOUNT", "DOCNUM", "MEMO"],
  ["!SPL", "SPLID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "CLASS", "AMOUNT", "DOCNUM", "MEMO"],
  ["!ENDTRNS"],
];
const TRNS_IIF = iif([
  ...TRNS_HEAD,
  ["TRNS", "", "BILL", "7/16/98", "Accounts Payable", "Bayshore Water", "", "-59.25", "", ""],
  ["SPL", "", "BILL", "7/16/98", "Utilities:Water", "", "", "59.25", "", "July water"],
  ["ENDTRNS"],
  ["TRNS", "", "CHECK", "7/20/1998", "Checking", "Bayshore Water", "", '"-1,059.25"', "1042", ""],
  ["SPL", "", "CHECK", "7/20/1998", "Accounts Payable", "Bayshore Water", "", "59.25", "", ""],
  ["SPL", "", "CHECK", "7/20/1998", "Truck", "", "", '"1,000.00"', "", "Tires"],
  ["SPL", "", "CHECK", "7/20/1998", "Utilities:Water", "", "", "0", "", "a line of nothing"],
  ["ENDTRNS"],
  ["TRNS", "", "ESTIMATES", "7/21/1998", "Estimates", "A Customer", "", "500", "", ""],
  ["SPL", "", "ESTIMATES", "7/21/1998", "Income Account", "", "", "-500", "", ""],
  ["ENDTRNS"],
]);

function pureIif() {
  console.log("\n— QuickBooks Desktop's .iif —");
  check("a file is known as IIF by its first header row, and a spreadsheet's text is not", looksLikeIif(LIST_IIF) && looksLikeIif("\uFEFF" + TRNS_IIF) && !looksLikeIif("Date,Type,Num\r\n") && !looksLikeIif("!important note\t"));
  const list = readIif(LIST_IIF);
  const kind = (name: string) => list.accounts.find((a) => a.name === name)?.kind;
  check("the chart of accounts: every posting account, under its full name", list.accounts.length === 13 && list.journal === null && !!kind("Owner's Equity:Owner's Contribution") && !!kind("Utilities:Water"));
  check(
    "each of Intuit's type keywords is the kind it means",
    kind("Checking")?.band === "bank" && kind("Checking")?.cash === true && kind("Accounts Receivable")?.band === "currentAsset" && kind("Truck")?.band === "fixedAsset" && kind("Accounts Payable")?.band === "liability" && kind("Credit Card")?.band === "card" &&
      kind("Truck Loan")?.band === "longTermLiability" && kind("Income Account")?.band === "income" && kind("Interest Earned")?.band === "otherIncome" && kind("Materials")?.band === "cogs" && kind("Penalties")?.type === "EXPENSE" && kind("Payroll Liabilities")?.type === "LIABILITY",
    JSON.stringify(list.accounts.map((a) => [a.name, a.kind]))
  );
  check("a non-posting account is left out, and a type nobody knows is reported", !kind("Estimates") && !kind("Mystery") && list.unknownTypes.join() === "HOLOGRAM");
  check("its number and description come along", list.accounts.find((a) => a.name === "Payroll Liabilities")?.number === "2100" && list.accounts.find((a) => a.name === "Truck")?.description === "The delivery truck");

  // With account numbers switched on, Desktop's reports print them before every level's name; its .iif keeps them in ACCNUM.
  const numbered = readQboJournal(
    parseCsv(
      [
        `Trans #,Type,Date,Num,Name,Memo,Account,Debit,Credit`,
        `1,Bill,07/16/2024,,Bayshore Water,July water,65100 \u00b7 Utilities:65110 \u00b7 Water,59.25,`,
        `,,,,Bayshore Water,,20000 \u00b7 Accounts Payable,,59.25`,
        `TOTAL,,,,,,,59.25,59.25`,
      ].join("\r\n")
    )
  );
  const numberedPlan = numbered.ok ? planQboImport(numbered.entries, list.accounts, []) : null;
  check(
    "the numbers Desktop prints before an account's name in the Journal are not its name: the .iif's accounts are found",
    numbered.ok && numbered.entries[0].lines.map((l) => l.account).join() === "Utilities:Water,Accounts Payable" && !!numberedPlan?.ok && numberedPlan.accounts.length === 2,
    JSON.stringify([numbered, numberedPlan])
  );

  const t = readIif(TRNS_IIF);
  const j = t.journal;
  check("transactions: debits positive, credits negative, a quoted amount with a comma", !!j && j.ok && j.entries.length === 2 && j.totalCents === 5_925 + 5_925 + 100_000, JSON.stringify(j));
  if (j?.ok) {
    const [bill, paid] = j.entries;
    check("a bill credits payables and debits the expense, on its day", bill.type === "BILL" && bill.date.toISOString().slice(0, 10) === "1998-07-16" && bill.name === "Bayshore Water" && bill.lines.some((l) => l.account === "Accounts Payable" && l.creditCents === 5_925) && bill.lines.some((l) => l.account === "Utilities:Water" && l.debitCents === 5_925 && l.memo === "July water"));
    check("a check keeps its number, and a line of nothing is dropped", paid.num === "1042" && paid.lines.length === 3 && paid.lines.some((l) => l.account === "Checking" && l.creditCents === 105_925));
    check("an estimate posts nothing and is left out", !j.entries.some((e) => e.type === "ESTIMATES"));
  }
  const lopsided = readIif(iif([...TRNS_HEAD, ["TRNS", "", "CHECK", "7/20/1998", "Checking", "", "", "-10", "", ""], ["SPL", "", "CHECK", "7/20/1998", "Truck", "", "", "9", "", ""], ["ENDTRNS"]])).journal;
  check("a transaction that doesn't balance refuses the file", !!lopsided && !lopsided.ok && /don't match/.test((lopsided.problems ?? []).join()));
  const baddate = readIif(iif([...TRNS_HEAD, ["TRNS", "", "CHECK", "someday", "Checking", "", "", "-10", "", ""], ["SPL", "", "CHECK", "someday", "Truck", "", "", "10", "", ""], ["ENDTRNS"]])).journal;
  check("…and so does a date that isn't one, said once", !!baddate && !baddate.ok && (baddate.problems ?? []).length === 1);
  const onlyEstimates = readIif(iif([...TRNS_HEAD, ["TRNS", "", "PURCHORD", "7/21/1998", "Purchase Orders", "", "", "-5", "", ""], ["SPL", "", "PURCHORD", "7/21/1998", "Truck", "", "", "5", "", ""], ["ENDTRNS"]])).journal;
  check("a file of only purchase orders has nothing for the books", !!onlyEstimates && !onlyEstimates.ok && /no transactions that post/.test(onlyEstimates.error));
}

// A GnuCash book as GnuCash writes it: one element per line, accounts in a
// tree under a ROOT, amounts as fractions, the template transactions of a
// scheduled one at the end.
const cmdty = (id: string, space = "ISO4217") => `<cmdty:space>${space}</cmdty:space>\n    <cmdty:id>${id}</cmdty:id>`;
const account = (id: string, name: string, type: string, parent?: string, extra = "") =>
  `<gnc:account version="2.0.0">\n  <act:name>${name}</act:name>\n  <act:id type="guid">${id}</act:id>\n  <act:type>${type}</act:type>\n  <act:commodity>\n    ${cmdty("USD")}\n  </act:commodity>\n  <act:commodity-scu>100</act:commodity-scu>\n${extra}${parent ? `  <act:parent type="guid">${parent}</act:parent>\n` : ""}</gnc:account>`;
const split = (accountId: string, value: string, memo = "") =>
  `    <trn:split>\n      <split:id type="guid">s${Math.abs(value.length * 7919 + accountId.length)}</split:id>\n${memo ? `      <split:memo>${memo}</split:memo>\n` : ""}      <split:reconciled-state>n</split:reconciled-state>\n      <split:value>${value}</split:value>\n      <split:quantity>${value}</split:quantity>\n      <split:account type="guid">${accountId}</split:account>\n    </trn:split>`;
const txn = (posted: string, description: string, splits: string[], opts: { num?: string; currency?: string } = {}) =>
  `<gnc:transaction version="2.0.0">\n  <trn:id type="guid">t${posted.replace(/\D/g, "")}</trn:id>\n  <trn:currency>\n    ${cmdty(opts.currency ?? "USD")}\n  </trn:currency>\n${opts.num ? `  <trn:num>${opts.num}</trn:num>\n` : ""}  <trn:date-posted>\n    <ts:date>${posted}</ts:date>\n  </trn:date-posted>\n  <trn:date-entered>\n    <ts:date>2024-01-01 09:00:00 +0000</ts:date>\n  </trn:date-entered>\n  <trn:description>${description}</trn:description>\n  <trn:splits>\n${splits.join("\n")}\n  </trn:splits>\n</gnc:transaction>`;
const ACCOUNTS_XML = [
  account("root", "Root Account", "ROOT"),
  account("assets", "Assets", "ASSET", "root"),
  account("checking", "Checking One", "BANK", "assets", "  <act:description>The operating account</act:description>\n"),
  account("till", "Till", "CASH", "assets"),
  account("fund", "Index Fund", "MUTUAL", "assets"),
  account("ar", "Owed to us", "RECEIVABLE", "assets"),
  account("visa", "Visa", "CREDIT", "root"),
  account("loan", "Van loan", "LIABILITY", "root"),
  account("ap", "Owed by us", "PAYABLE", "root"),
  account("equity", "Opening Balances", "EQUITY", "root"),
  account("income", "Income", "INCOME", "root"),
  account("sales", "Sales &amp; Service", "INCOME", "income", "  <act:code>4010</act:code>\n"),
  account("exp", "Expenses", "EXPENSE", "root"),
  account("rent", "Rent: Shop", "EXPENSE", "exp"),
  account("unused", "Never Used", "EXPENSE", "exp"),
];
const TXNS_XML = [
  // An old book's amounts sit over 100000; its day is the writer's own.
  txn("2024-01-02 21:18:41 +0200", "Opening Balance", [split("checking", "500000000/100000"), split("equity", "-500000000/100000")]),
  txn("2024-01-05 10:59:00 +0000", "Landlord &lt;Main St&gt;", [split("rent", "120000/100", "January"), split("checking", "-120000/100")], { num: "1001" }),
  txn("2024-01-09 10:59:00 +0000", "Tuesday's sales", [split("till", "30000/100"), split("visa", "0/100"), split("sales", "-30000/100")]),
  txn("2024-01-11 10:59:00 +0000", "Bought the fund", [split("fund", "100000/100"), split("checking", "-100000/100")]),
  txn("2024-01-12 10:59:00 +0000", "Nothing at all", [split("till", "0/100"), split("sales", "0/100")]),
];
const book = (accounts: string[], txns: string[], tail = "") =>
  `<?xml version="1.0" encoding="utf-8" ?>\n<gnc-v2\n     xmlns:gnc="http://www.gnucash.org/XML/gnc"\n     xmlns:act="http://www.gnucash.org/XML/act">\n<gnc:count-data cd:type="book">1</gnc:count-data>\n<gnc:book version="2.0.0">\n<book:id type="guid">b1</book:id>\n<gnc:commodity version="2.0.0">\n  ${cmdty("USD")}\n</gnc:commodity>\n${accounts.join("\n")}\n${txns.join("\n")}\n${tail}</gnc:book>\n</gnc-v2>\n`;
const TEMPLATES = `<gnc:template-transactions>\n${account("tmpl", "Template Root", "BANK")}\n${txn("2024-02-01 10:59:00 +0000", "A schedule's template", [split("tmpl", "999/100")])}\n</gnc:template-transactions>\n`;
const BOOK_XML = book(ACCOUNTS_XML, TXNS_XML, TEMPLATES);

function pureGnucash() {
  console.log("\n— a GnuCash book —");
  const b = readGnucash(gzipSync(bytes(BOOK_XML)));
  check("a compressed book reads the same as a plain one", b.ok && JSON.stringify(b) === JSON.stringify(readGnucash(bytes(BOOK_XML))), JSON.stringify(b).slice(0, 300));
  if (!b.ok) return;
  const kind = (name: string) => b.accounts.find((a) => a.name === name)?.kind;
  check("accounts are named by their place in the tree, the root left off", b.accounts.length === 14 && !!kind("Assets:Checking One") && !!kind("Income:Sales & Service") && !b.accounts.some((a) => /Root|Template/.test(a.name)));
  check("a colon in a name is not another level", !!kind("Expenses:Rent- Shop"));
  check(
    "each GnuCash type is the kind it means",
    kind("Assets:Checking One")?.cash === true && kind("Assets:Till")?.cash === true && kind("Assets:Index Fund")?.band === "currentAsset" && kind("Assets:Owed to us")?.band === "currentAsset" && kind("Visa")?.band === "card" && kind("Van loan")?.type === "LIABILITY" && kind("Owed by us")?.type === "LIABILITY" && kind("Opening Balances")?.type === "EQUITY" &&
      kind("Income:Sales & Service")?.band === "income" && kind("Expenses:Rent- Shop")?.band === "expense",
    JSON.stringify(b.accounts.map((a) => [a.name, a.kind]))
  );
  check("an account's own code and description come along", b.accounts.find((a) => a.name === "Income:Sales & Service")?.number === "4010" && b.accounts.find((a) => a.name === "Assets:Checking One")?.description === "The operating account");
  const j = b.journal;
  check("every transaction with money in it, and the one with none counted", j.entries.length === 4 && j.emptySkipped === 1 && j.totalCents === 500_000 + 120_000 + 30_000 + 100_000, JSON.stringify([j.entries.length, j.emptySkipped, j.totalCents]));
  check("a fraction over any denominator is cents", j.entries[0].lines.some((l) => l.account === "Assets:Checking One" && l.debitCents === 500_000));
  check("the day is the one the book wrote, whatever its clock", j.entries[0].date.toISOString().slice(0, 10) === "2024-01-02");
  check("a transaction keeps its number, description and each split's memo", j.entries[1].num === "1001" && j.entries[1].name === "Landlord <Main St>" && j.entries[1].lines.some((l) => l.memo === "January" && l.debitCents === 120_000) && j.entries[1].lines.some((l) => l.memo === "Landlord <Main St>"));
  check("a split of nothing is dropped", j.entries[2].lines.length === 2);
  check("a scheduled transaction's template is not the books", !j.entries.some((e) => /template/.test(e.name)));
  const plan = planQboImport(j.entries, b.accounts, []);
  check("only the accounts its transactions use are planned, each in its kind's codes", plan.ok && plan.accounts.length === 6 && plan.accounts.find((a) => a.qboName === "Assets:Checking One")?.code === "1100" && plan.accounts.find((a) => a.qboName === "Income:Sales & Service")?.code === "4010" && plan.accounts.find((a) => a.qboName === "Expenses:Rent- Shop")?.name === "Expenses: Rent- Shop", JSON.stringify(plan));

  // GnuCash makes Imbalance-USD and Orphan-USD itself, as BANK accounts: what Check & Repair balances a transaction into.
  const scrubbed = readGnucash(bytes(book([...ACCOUNTS_XML, account("imb", "Imbalance-USD", "BANK", "root"), account("orphan", "Orphan-USD", "BANK", "root"), account("usd", "Imbalance-USD", "BANK", "assets")], TXNS_XML)));
  const scrubKind = (name: string) => (scrubbed.ok ? scrubbed.accounts.find((a) => a.name === name)?.kind : undefined);
  check(
    "GnuCash's own Imbalance and Orphan accounts are not cash, though it types them as banks",
    scrubKind("Imbalance-USD")?.band === "currentAsset" && !scrubKind("Imbalance-USD")?.cash && scrubKind("Orphan-USD")?.band === "currentAsset" && scrubKind("Assets:Imbalance-USD")?.band === "currentAsset" && !scrubKind("Assets:Imbalance-USD")?.cash && scrubKind("Assets:Checking One")?.cash === true,
    JSON.stringify(scrubbed).slice(0, 300)
  );
  const twoTemplates = readGnucash(bytes(book(ACCOUNTS_XML, TXNS_XML, TEMPLATES + TEMPLATES)));
  check("the book is read around its templates, however many there are", twoTemplates.ok && JSON.stringify(twoTemplates) === JSON.stringify(b));

  console.log("\n— books that can't come in —");
  const sqlite = readGnucash(bytes("SQLite format 3\u0000 and the rest of a database"));
  check("a book saved as a database is told how to save it as XML", !sqlite.ok && /Save As/.test(sqlite.error) && /XML/.test(sqlite.error));
  const notBook = readGnucash(bytes("<?xml version='1.0'?><html><body>hello</body></html>"));
  check("some other XML is not a book", !notBook.ok && /isn't a GnuCash book/.test(notBook.error));
  const cut = readGnucash(gzipSync(bytes(BOOK_XML)).subarray(0, 200));
  check("a damaged file says so", !cut.ok && /couldn't be unpacked/.test(cut.error));
  // A few KB that unpack to more than the task's memory should ever hold as text.
  const bomb = readGnucash(gzipSync(Buffer.concat([Buffer.from(BOOK_XML), Buffer.alloc(65 * 1024 * 1024, 0x20)])));
  check("a small file that unpacks past 64 MB is refused before it is held as text", !bomb.ok && /couldn't be unpacked/.test(bomb.error));
  const aud = readGnucash(bytes(book(ACCOUNTS_XML, [...TXNS_XML, txn("2024-01-15 10:59:00 +0000", "Sydney", [split("till", "100/100"), split("sales", "-100/100")], { currency: "AUD" })])));
  check("a book with another currency's transactions is refused whole, and says which", !aud.ok && /1 in AUD/.test(aud.error));
  const oneSided = readGnucash(bytes(book(ACCOUNTS_XML, [...TXNS_XML, txn("2024-01-16 10:59:00 +0000", "half entered", [split("till", "-2345000/100000")])])));
  check("a transaction that doesn't balance refuses the book, and says how GnuCash mends it", !oneSided.ok && /Check & Repair/.test(oneSided.error) && /don't match/.test((oneSided.problems ?? []).join()));
  const thirds = readGnucash(bytes(book(ACCOUNTS_XML, [txn("2024-01-17 10:59:00 +0000", "a third", [split("till", "1/3"), split("sales", "-1/3")])])));
  check("an amount that isn't whole cents is refused, not rounded", !thirds.ok && /whole cents/.test((thirds.problems ?? []).join()));
  const stray = readGnucash(bytes(book(ACCOUNTS_XML, [txn("2024-01-18 10:59:00 +0000", "to nowhere", [split("till", "100/100"), split("gone", "-100/100")])])));
  check("a split to an account the book doesn't have is refused", !stray.ok && /doesn't have/.test((stray.problems ?? []).join()));
  const closingTxn = txn("2024-12-31 10:59:00 +0000", "Closing Entries", [split("sales", "30000/100"), split("equity", "-30000/100")]).replace("  <trn:splits>", `  <trn:slots>\n    <slot>\n      <slot:key>book_closing</slot:key>\n      <slot:value type="integer">1</slot:value>\n    </slot>\n  </trn:slots>\n  <trn:splits>`);
  const closedBook = readGnucash(bytes(book(ACCOUNTS_XML, [...TXNS_XML, closingTxn])));
  check("GnuCash's own Close Book entries are left out: the years are closed here already", closedBook.ok && closedBook.journal.entries.length === 4 && !closedBook.journal.entries.some((e) => e.name === "Closing Entries"));
  const empty = readGnucash(bytes(book(ACCOUNTS_XML, [])));
  check("a book with no transactions has nothing to import", !empty.ok && /no transactions/.test(empty.error));
  const odd = readGnucash(bytes(book([...ACCOUNTS_XML, account("odd", "Odd one", "HOLOGRAM", "root")], TXNS_XML)));
  check("an account type nobody knows is reported, and the rest read", odd.ok && odd.unknownTypes.join() === "HOLOGRAM" && odd.accounts.length === 14);
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-movein-verify";
const OWNER = "zz-movein-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:movein");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { importGnucash, importQuickbooks } = await import("@/lib/quickbooksImport");
  const { trialBalance } = await import("@/lib/reports");
  const { endOfDay } = await import("@/lib/period");
  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    console.log("\n— database: a GnuCash book —");
    const g = workspaceDb((await createWorkspace({ slug: `${SLUG}-g`, name: "Verify GnuCash", ownerEmail: OWNER })).id);
    const file = { name: "books.gnucash", bytes: new Uint8Array(gzipSync(bytes(BOOK_XML))) };
    const before = await g.account.count();
    const preview = await importGnucash(g, file, false);
    check("the preview says what would come in, and writes nothing", preview.ok && !preview.imported && preview.entries === 4 && preview.newAccounts.length === 6 && preview.totalCents === 750_000 && (await g.account.count()) === before && (await g.journalEntry.count()) === 0, JSON.stringify(preview));
    const done = await importGnucash(g, file, true);
    check("the import brings in every transaction and the accounts they use", done.ok && done.imported && done.entries === 4 && (await g.journalEntry.count()) === 4 && (await g.account.count()) === before + 6, JSON.stringify(done));
    const tb = await trialBalance(g, endOfDay(new Date("2024-12-31")));
    const checking = await g.account.findFirstOrThrow({ where: { name: "Assets: Checking One" } });
    const held = await g.journalLine.aggregate({ where: { accountId: checking.id }, _sum: { debitCents: true, creditCents: true } });
    check("the books balance and the bank holds what the book had in it", tb.balanced && checking.isCash && Number(held._sum.debitCents ?? 0) - Number(held._sum.creditCents ?? 0) === 500_000 - 120_000 - 100_000);
    const rent = await g.journalEntry.findFirstOrThrow({ where: { memo: { contains: "Landlord" } }, include: { lines: true } });
    check("an entry keeps its day, number and description", rent.date.toISOString().slice(0, 10) === "2024-01-05" && rent.memo === "#1001 Landlord <Main St>" && rent.lines.some((l) => l.memo === "January"), rent.memo ?? "");
    const again = await importGnucash(g, file, true);
    check("the same book again adds nothing", again.ok && again.entries === 0 && again.alreadyThere === 4 && (await g.journalEntry.count()) === 4, JSON.stringify(again));
    const grown = { name: "books.gnucash", bytes: bytes(book(ACCOUNTS_XML, [...TXNS_XML, txn("2024-02-03 10:59:00 +0000", "February rent", [split("rent", "120000/100"), split("checking", "-120000/100")])])) };
    const more = await importGnucash(g, grown, true);
    check("the book a month on adds only the new month", more.ok && more.entries === 1 && more.newAccounts.length === 0 && (await g.journalEntry.count()) === 5, JSON.stringify(more));
    const ahead = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const postDated = await importGnucash(g, { name: "b.gnucash", bytes: bytes(book(ACCOUNTS_XML, [...TXNS_XML, txn(`${ahead} 10:59:00 +0000`, "a post-dated check", [split("rent", "100/100"), split("checking", "-100/100")])])) }, true);
    check("a book with a transaction dated ahead says what to do in GnuCash", !postDated.ok && /in GnuCash/.test(postDated.error) && (await g.journalEntry.count()) === 5, JSON.stringify(postDated));
    const odd = await importGnucash(g, { name: "b.gnucash", bytes: bytes(book([...ACCOUNTS_XML, account("odd", "Odd one", "HOLOGRAM", "root")], [txn("2024-03-01 10:59:00 +0000", "to the odd one", [split("odd", "100/100"), split("checking", "-100/100")])])) }, true);
    check("a transaction on an account of an unknown type is refused in GnuCash's words, not QuickBooks'", !odd.ok && /HOLOGRAM/.test(odd.error) && !/QuickBooks|Account List/.test(odd.error) && (await g.journalEntry.count()) === 5, JSON.stringify(odd));

    console.log("\n— database: QuickBooks Desktop —");
    const d = workspaceDb((await createWorkspace({ slug: `${SLUG}-d`, name: "Verify Desktop", ownerEmail: OWNER })).id);
    const listFile = { name: "lists.IIF", bytes: bytes(LIST_IIF) };
    // Desktop's Journal report as a spreadsheet: its own column names, the first of them one Online doesn't have.
    const journalCsv = [
      `Trans #,Type,Date,Num,Name,Memo,Account,Debit,Credit`,
      `1,Bill,07/16/2024,,Bayshore Water,July water,Utilities:Water,59.25,`,
      `,,,,Bayshore Water,,Accounts Payable,,59.25`,
      `,,,,,,,59.25,59.25`,
      `2,Check,07/20/2024,1042,Bayshore Water,,Accounts Payable,59.25,`,
      `,,,,,Tires,Truck,"1,000.00",`,
      `,,,,,,Checking,,"1,059.25"`,
      `,,,,,,,"1,059.25","1,059.25"`,
      `TOTAL,,,,,,,"1,118.50","1,118.50"`,
    ].join("\r\n");
    const both = await importQuickbooks(d, { journal: { name: "Journal.csv", bytes: bytes(journalCsv) }, accounts: listFile }, true);
    check("Desktop's Journal report with its chart of accounts as .iif", both.ok && both.entries === 2 && both.newAccounts.length === 4 && both.totalCents === 111_850, JSON.stringify(both));
    const truck = await d.account.findFirstOrThrow({ where: { name: "Truck" } });
    check("…each account the kind the .iif says: the truck a fixed asset, the bank cash", /^1[5-9]/.test(truck.code) && truck.description === "The delivery truck" && (await d.account.findFirstOrThrow({ where: { name: "Checking" } })).isCash);
    const swapped = await importQuickbooks(d, { journal: listFile, accounts: null }, false);
    check("the list put where the Journal goes is told Desktop exports no transactions as IIF", !swapped.ok && /doesn't export those as IIF/.test(swapped.error), JSON.stringify(swapped));
    const noChart = await importQuickbooks(d, { journal: { name: "Journal.csv", bytes: bytes(journalCsv) }, accounts: { name: "classes.iif", bytes: bytes(iif([["!CLASS", "NAME"], ["CLASS", "Retail"]])) } }, false);
    check("an .iif with no chart of accounts says which box to tick", !noChart.ok && /Chart of Accounts/.test(noChart.error), JSON.stringify(noChart));
    const d2 = workspaceDb((await createWorkspace({ slug: `${SLUG}-t`, name: "Verify IIF", ownerEmail: OWNER })).id);
    const whole = await importQuickbooks(d2, { journal: { name: "all.iif", bytes: bytes(LIST_IIF + TRNS_IIF.replace(/\/(19)?98\t/g, "/2024\t")) }, accounts: null }, true);
    check("an .iif that carries transactions and their accounts is the whole move", whole.ok && whole.entries === 2 && whole.newAccounts.length === 4 && (await trialBalance(d2, endOfDay(new Date("2024-12-31")))).balanced, JSON.stringify(whole));
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(pureIif)
  .then(pureGnucash)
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
