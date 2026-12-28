// Inventory: goods in and out, what they cost, and that the balance sheet
// holds what is in stock. docs/inventory.md.
//
//   pnpm run verify:inventory
//
// The arithmetic is pure and runs in CI's `check`. The rest needs a local
// database (CI's db-check has one); companies are deleted afterwards.
import { local } from "./kit";
import { averageCents, costOf, isInventoryName, stockProblem } from "@/lib/inventory";
import { endOfDay } from "@/lib/period";
import { account, ago, bankRow, cashBooks, checker, on, seeded } from "./documentsKit";

const { counts, check, refused } = checker();
const n = (x: number) => Math.round(x * 1000);

function pure() {
  console.log("\n— what one costs —");
  check("everything in stock costs the average, and the last takes what is left", costOf(n(1), { quantityMilli: n(3), valueCents: 1000 }) === 333 && costOf(n(2), { quantityMilli: n(3), valueCents: 1000 }) === 667 && costOf(n(3), { quantityMilli: n(3), valueCents: 1000 }) === 1000 && averageCents({ quantityMilli: n(3), valueCents: 1000 }) === 333);
  const day = (d: number) => on(2026, 1, d);
  const m = (d: number, q: number, costCents: number) => ({ date: day(d), quantityMilli: n(q), costCents });
  check("short on any day is short, whatever came in later", /Candle 2 short on Jan 5, 2026/.test(stockProblem("Candle", [m(1, 3, 300), m(5, -5, -500), m(9, 5, 500)]) ?? ""));
  check("a day's goods in and out count together, in either order", stockProblem("Candle", [m(5, -5, -500), m(5, 5, 500)]) === null);
  check("value with no goods, or less than none, isn't left behind", [[m(1, 1, 100), m(2, -1, -50)], [m(1, 2, 100), m(2, -1, -150)]].every((x) => /average cost|worth less than nothing/.test(stockProblem("Candle", x) ?? "")));
  check("the Inventory account is one named for goods", ["Inventory", "Inventory Asset", "Merchandise inventory", "Stock", "Stock on hand"].every(isInventoryName));
  check(
    "…never one named for shares, or money owed",
    !["Stock Subscription Receivable", "Investment in Common Stock", "Preferred Stock", "Inventory Reserve", "Stock options", "Livestock", "Inventory Receivable"].some(isInventoryName)
  );
  let off = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = seeded(seed);
    const at = { quantityMilli: 0, valueCents: 0 };
    let [bought, sold] = [0, 0];
    for (let k = 0; k < 60; k++) {
      if (r.int(0, 1) === 0) {
        const cost = r.int(0, 99_999);
        at.quantityMilli += r.int(1, 50_000);
        at.valueCents += cost;
        bought += cost;
      } else if (at.quantityMilli > 0) {
        const q = r.int(0, 4) === 0 ? at.quantityMilli : r.int(1, at.quantityMilli);
        const cost = costOf(q, at);
        at.quantityMilli -= q;
        at.valueCents -= cost;
        sold += cost;
      }
      if (at.valueCents < 0 || (at.quantityMilli === 0 && at.valueCents !== 0) || bought !== sold + at.valueCents) off++;
    }
  }
  check("over any run of purchases and sales, what was paid is what was sold and what is left, to the cent", off === 0, off);
}

const SLUGS = ["zz-stock-a", "zz-stock-b"];
const OWNER = "zz-stock-verify@example.invalid";

const windowsOf = (now: Date) => ({
  month: { from: new Date(now.getFullYear(), now.getMonth(), 1), to: now },
  lastMonth: { from: new Date(now.getFullYear(), now.getMonth() - 1, 1), to: new Date(new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1) },
});

async function withDatabase() {
  if (!local()) return console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:inventory");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const S = await import("@/lib/inventory");
  const I = await import("@/lib/invoices");
  const B = await import("@/lib/bills");
  const R = await import("@/lib/reports");
  const { overviewFigures } = await import("@/lib/overview");
  const { companyNow } = await import("@/lib/companyClock");
  const { deleteEntry, reclassifyLine, reverseEntry } = await import("@/lib/journalEdits");
  const { nonCash } = await import("@/lib/runway");
  const { addTransaction } = await import("@/lib/manual");
  const { removeAccount } = await import("@/lib/accountEdits");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await clean();
  try {
    const [a, b] = [await createWorkspace({ slug: SLUGS[0], name: "Alder & Co", ownerEmail: OWNER }), await createWorkspace({ slug: SLUGS[1], name: "Birch Ltd", ownerEmail: OWNER })];
    const [db, other] = [workspaceDb(a.id), workspaceDb(b.id)];
    const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const supplies = await account(db, "6900");
    const sales = await account(db, "4000");
    const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(`refused: ${(r as unknown as { error: string }).error}`);
      return r as Extract<T, { ok: true }>;
    };
    let made = 0;
    const key = () => `${String(++made).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const there = async (id: string) => {
      const [i] = await S.listItems(db, { id });
      return `${i.quantityMilli / 1000} for ${(i.valueCents / 100).toFixed(2)}`;
    };
    /** Inventory and COGS on the balance sheet's day, and that everything ties. */
    const books = async (d = ago(0), basis: "cash" | "accrual" = "cash") => {
      const t = await R.trialBalance(db, endOfDay(d), basis);
      const s = await R.balanceSheet(db, endOfDay(d), basis);
      if (!t.balanced || !s.balanced) check("the books balance", false, { t, s });
      const rows = t.sections.flatMap((x) => x.rows);
      const at = (id: string) => rows.filter((r) => r.id === id).reduce((x, r) => x + r.debitBal - r.creditBal, 0) / 100;
      return `${at(stockAcct)} ${at(cogsAcct)}`;
    };

    console.log("\n— items —");
    // A chart that was moved in has its own, with no tax line.
    const theirs = await other.account.create({ data: { code: "6050", name: "Cost of goods sold", type: "EXPENSE", normalBalance: "DEBIT", taxLine: null } });
    const first0 = ok(await S.saveItem(other, { name: "Theirs", sku: null, unitPriceCents: 0 })).id;
    check("a chart's own Cost of Goods Sold is used, tax line or not", (await other.item.findUniqueOrThrow({ where: { id: first0 } })).cogsAccountId === theirs.id);
    const twice = await Promise.all([1, 2].map(() => S.saveItem(db, { name: " Soy  candle ", sku: "C-8", unitPriceCents: 20_00, clientReference: "11111111-1111-4111-8111-111111111111" })));
    const candle = ok(twice[0]).id;
    check("pressed twice, added once", twice.every((r) => r.ok && r.id === candle) && (await db.item.count()) === 1, twice);
    const { inventoryAccountId: stockAcct, cogsAccountId: cogsAcct } = await db.item.findUniqueOrThrow({ where: { id: candle } });
    const accts = await db.account.findMany({ where: { id: { in: [stockAcct, cogsAcct] } }, orderBy: { code: "asc" }, select: { name: true, type: true, taxLine: true } });
    check("a chart without them gets Inventory and Cost of Goods Sold, on the tax form's line", accts[0].name === "Inventory" && accts[0].type === "ASSET" && accts[1].name === "Cost of Goods Sold" && accts[1].taxLine === "cogs", accts);
    refused("a SKU is one item's", await S.saveItem(db, { name: "Other", sku: "C-8", unitPriceCents: 0 }), /already has the SKU C-8/);
    const soap = ok(await S.saveItem(db, { name: "Soap", sku: null, unitPriceCents: 5_00 })).id;
    check("the next item uses the same accounts", (await db.item.findUniqueOrThrow({ where: { id: soap } })).inventoryAccountId === stockAcct);

    console.log("\n— by hand —");
    await bankRow(db, bank.id, ago(60), -10_00, [[supplies.id, 10_00]], "WAX CO");
    const first = { itemId: candle, date: ago(60), quantityMilli: n(10), costCents: 10_00, fromAccountId: supplies.id, clientReference: key() };
    const pressed = await Promise.all([S.addStock(db, first), S.addStock(db, first)]);
    check("stock added once however often it is pressed, its cost moved off the expense it was filed to", pressed.every((r) => r.ok) && (await there(candle)) === "10 for 10.00" && (await books()) === "10 0" && (await R.profitAndLoss(db, ago(90), endOfDay(ago(0)))).netIncome === 0, pressed);
    refused("the cost can't come off a bank", await S.addStock(db, { ...first, fromAccountId: bank.id, clientReference: key() }), /can't come off/);
    ok(await S.addStock(db, { ...first, date: ago(50), costCents: 30_00, clientReference: key() }));
    const sale = key();
    const sold = ok(await S.recordSale(db, { itemId: candle, date: ago(40), quantityMilli: n(5), clientReference: sale }));
    check("sold at the average, booked to cost of goods sold on the day", sold.costCents === 10_00 && (await there(candle)) === "15 for 30.00" && (await books(ago(40))) === "30 10" && (await books(ago(41))) === "40 0", [await there(candle), await books(ago(40))]);
    const again = { itemId: candle, date: ago(40), quantityMilli: n(5), clientReference: sale };
    check("pressed again after a lost answer, it says what it came to", ok(await S.recordSale(db, again)).costCents === 10_00 && (await db.stockMovement.count()) === 3);
    refused("and asking for something else says it was saved", await S.recordSale(db, { ...again, quantityMilli: n(6) }), /saved the first time, as 5 on/);
    refused("more than there is isn't sold", await S.recordSale(db, { itemId: candle, date: ago(39), quantityMilli: n(16), clientReference: key() }), /leave Soy candle 1 short/);
    refused("nor more than there was that day", await S.recordSale(db, { itemId: candle, date: ago(55), quantityMilli: n(11), clientReference: key() }), /leave Soy candle 1 short/);
    check("and a refusal moved nothing", (await there(candle)) === "15 for 30.00" && (await db.stockMovement.count()) === 3);
    const moves = await S.itemMovements(db, candle, 50);
    refused("a purchase sold from since can't be undone", await S.undoMovement(db, moves.find((m) => m.costCents === 30_00)!.id), /has gone out or been counted since/);
    const saleEntry = moves.find((m) => m.kind === "SALE")!;
    const entryOf = async (id: string) => (await db.stockMovement.findUniqueOrThrow({ where: { id }, select: { journalEntryId: true } })).journalEntryId!;
    const saleEntryId = await entryOf(saleEntry.id);
    check("its entry is found on the Journal by its memo, whatever the item is called since", saleEntry.entryMemo === "Cost of 5 × Soy candle sold" && moves.every((m) => !!m.entryMemo), moves);
    refused("its entry can't be deleted by itself", await deleteEntry(db, saleEntryId), /Undo it on the item's page/);
    refused("nor reversed", await reverseEntry(db, saleEntryId), /Undo it on the item's page/);
    check("a sale is undone with its entry", ok(await S.undoMovement(db, saleEntry.id)).mode === "deleted" && (await there(candle)) === "20 for 40.00" && (await books()) === "40 0" && (await db.journalEntry.count({ where: { id: saleEntryId } })) === 0);
    check("a count books what is missing", ok(await S.countStock(db, { itemId: candle, date: ago(30), countedMilli: n(18), clientReference: key() })).differenceMilli === -n(2) && (await there(candle)) === "18 for 36.00" && (await books()) === "36 4");
    ok(await S.countStock(db, { itemId: candle, date: ago(29), countedMilli: n(20), clientReference: key() }));
    check("and what is found", (await there(candle)) === "20 for 40.00" && (await books()) === "40 0");
    check("a count that agrees books nothing", ok(await S.countStock(db, { itemId: candle, date: ago(28), countedMilli: n(20), clientReference: key() })).differenceMilli === 0 && (await db.stockMovement.count()) === 4);
    refused("found where there were none, its cost has to be said", await S.countStock(db, { itemId: soap, date: ago(28), countedMilli: n(2), clientReference: key() }), /Add the stock with what it cost/);

    console.log("\n— on an invoice —");
    const customer = ok(await I.saveCustomer(db, { name: "Pat Doe", email: null, address: null })).id;
    const invoice = (q: number, patch: Partial<Parameters<typeof I.saveInvoice>[1]> = {}) => ({
      customerId: customer, date: ago(20), dueDate: ago(5), notes: null, paymentUrl: null, taxName: null, taxRateMilli: 0,
      lines: [{ description: "Candles", quantityMilli: n(q), unitPriceCents: 20_00, accountId: sales.id, taxable: false, itemId: candle }], ...patch,
    });
    const i1 = ok(await I.saveInvoice(db, invoice(4))).id;
    check("a draft takes nothing", (await there(candle)) === "20 for 40.00");
    ok(await I.issueInvoice(db, i1));
    check("issued, they leave at cost on its date", (await there(candle)) === "16 for 32.00" && (await books(ago(20))) === "32 8" && (await books(ago(21))) === "40 0", [await there(candle), await books(ago(20))]);
    ok(await S.addStock(db, { ...first, date: ago(15), quantityMilli: n(4), costCents: 28_00, clientReference: key() }));
    const before = (await db.stockMovement.findFirstOrThrow({ where: { invoiceId: i1 }, select: { id: true } })).id;
    ok(await I.saveInvoice(db, invoice(4, { notes: "Thank you" }), { id: i1 }));
    check("a change of words costs nothing again", (await db.stockMovement.findFirstOrThrow({ where: { invoiceId: i1 }, select: { id: true } })).id === before && (await there(candle)) === "20 for 60.00");
    ok(await I.saveInvoice(db, invoice(2), { id: i1 }));
    check("a change of quantity does, at the average of its own day", (await there(candle)) === "22 for 64.00" && (await db.stockMovement.count({ where: { invoiceId: i1 } })) === 1, await there(candle));
    refused("one for more than there is isn't saved", await I.saveInvoice(db, invoice(25), { id: i1 }), /short/);
    const i2 = ok(await I.saveInvoice(db, invoice(23))).id;
    refused("nor issued", await I.issueInvoice(db, i2), /leave Soy candle 5 short/);
    const still = await db.invoice.findUniqueOrThrow({ where: { id: i2 }, select: { status: true, number: true } });
    check("and it stays a draft with no number", still.status === "DRAFT" && still.number === null && (await there(candle)) === "22 for 64.00");
    refused("the movement is undone by the invoice, not by hand", await S.undoMovement(db, (await db.stockMovement.findFirstOrThrow({ where: { invoiceId: i1 }, select: { id: true } })).id), /It went out on INV-/);
    ok(await I.voidInvoice(db, i1));
    check("voided, they are back", (await there(candle)) === "24 for 68.00" && (await books()) === "68 0", await there(candle));

    console.log("\n— on a bill —");
    const bill = (q: number, cents: number, date = ago(12)) => ({ vendorName: "Wax Co", number: null, date, dueDate: ago(2), notes: null, lines: [{ description: null, amountCents: cents, accountId: supplies.id, itemId: soap, quantityMilli: n(q) }] });
    const cash = await cashBooks(db, [ago(12), ago(0)]);
    const b1 = ok(await B.saveBill(db, bill(10, 50_00))).id;
    const filed = await db.billLine.findFirstOrThrow({ where: { billId: b1 }, select: { accountId: true } });
    check("goods come in at the line's amount, filed to Inventory, and the cash books don't move", (await there(soap)) === "10 for 50.00" && filed.accountId === stockAcct && (await cashBooks(db, [ago(12), ago(0)])) === cash);
    const items = await S.listItems(db);
    const tie = await S.inventoryTie(db, items);
    check("on accrual the balance sheet holds exactly what is in stock; on cash, less the unpaid bill", tie.stockCents === 118_00 && tie.accrualCents === 118_00 && tie.cashCents === 68_00, tie);
    ok(await B.saveBill(db, bill(12, 54_00), b1));
    check("changed, the stock follows", (await there(soap)) === "12 for 54.00");
    ok(await S.recordSale(db, { itemId: soap, date: ago(10), quantityMilli: n(3), clientReference: key() }));
    refused("not below what has been sold", await B.saveBill(db, bill(2, 54_00), b1), /has gone out or been counted since/);
    refused("nor deleted", await B.removeBill(db, b1), /has gone out or been counted since/);
    refused("nor the goods taken off it, nor made fewer", await B.saveBill(db, { ...bill(12, 54_00), lines: [{ description: null, amountCents: 54_00, accountId: supplies.id }] }, b1), /has gone out or been counted since/);
    refused("…not even by one", await B.saveBill(db, bill(11, 54_00), b1), /has gone out or been counted since/);
    ok(await B.saveBill(db, bill(12, 60_00), b1));
    check("a corrected price goes to what is left", (await there(soap)) === "9 for 46.50");
    refused("and it is still a bill sold from", await B.removeBill(db, b1), /has gone out or been counted since/);
    ok(await B.saveBill(db, bill(12, 54_00), b1));
    const paid = await bankRow(db, bank.id, ago(1), -54_00, [[supplies.id, 54_00]], "WAX CO");
    check("a payment filed elsewhere is offered to be filed to Inventory, ticked", (await B.paymentsFor(db, b1)).find((c) => c.id === paid)?.refile === "suggest");
    const loose = ok(await B.matchPayment(db, { billId: b1, transactionId: paid, refile: false }));
    const off = await S.inventoryTie(db, await S.listItems(db));
    check("left there, the bill is named and not called unpaid", loose.openCents === 0 && off.misfiled.length === 1 && off.misfiled[0].cents === 54_00 && off.accrualCents - off.cashCents === 54_00, off);
    ok(await B.removePayment(db, (await B.billPayments(db, b1))[0].id));
    ok(await B.matchPayment(db, { billId: b1, transactionId: paid, refile: true }));
    const now = await S.inventoryTie(db, await S.listItems(db));
    check("paid, the cash balance sheet holds it too", now.cashCents === now.stockCents && now.accrualCents === now.stockCents && now.stockCents === 108_50 && now.misfiled.length === 0, now);
    const flow = await R.cashFlow(db, ago(90), endOfDay(ago(0)));
    check("and the cash flow still runs from the opening cash to the closing", flow.closingCash === flow.openingCash + flow.totals.operating + flow.totals.investing + flow.totals.financing && flow.closingCash === -64_00, flow);

    // Paid for twice, $10 of wax filed to supplies and $54 of soap to Inventory; what sold was bought with that.
    const all = { key: "all", from: ago(90), to: endOfDay(ago(0)) };
    const { expense } = await nonCash(db, [all]);
    const spent = (await R.profitAndLoss(db, all.from, all.to)).totalExpense - expense.all;
    check("burn is what was paid for goods, the day it was paid, whatever has sold", spent === 64_00, { spent, left: expense.all });
    const o = await overviewFigures(db, await companyNow(db));
    const plain = windowsOf(await companyNow(db));
    const month = async (w: { from: Date; to: Date }) => (await R.profitAndLoss(db, w.from, w.to)).totalExpense - (await nonCash(db, [{ key: "w", ...w }])).expense.w;
    check("and the Overview's burn so far is counted the same way as last month's", o.monthBurn === (await month(plain.month)) && o.lastMonthBurn === (await month(plain.lastMonth)), [o.monthBurn, o.lastMonthBurn]);
    const typed = await addTransaction(db, { direction: "OUT", date: ago(1), description: "x", amountCents: 1_00, fundsAccountId: bank.id, categoryAccountId: supplies.id, clientReference: "stock:mine" });
    refused("nobody else's entry may go by a reference like its own", typed, /reserved/);

    console.log("\n— closed books —");
    const i3 = ok(await I.saveInvoice(db, invoice(4), { issue: true })).id;
    const b2 = ok(await B.saveBill(db, bill(1, 5_00))).id;
    const hand = ok(await S.recordSale(db, { itemId: candle, date: ago(19), quantityMilli: n(2), clientReference: key() }));
    const was = [await there(candle), await there(soap)];
    ok(await closeBooks(db, ago(8)));
    const frozen = await books(ago(8));
    refused("nothing moves in them", await S.recordSale(db, { itemId: candle, date: ago(9), quantityMilli: n(1), clientReference: key() }), /closed through/);
    const id = (await S.itemMovements(db, candle, 50)).find((m) => m.kind === "SALE" && !m.invoice && !m.undone)!.id;
    check("undone, the goods come back today", ok(await S.undoMovement(db, id)).mode === "reversed" && hand.costCents > 0);
    refused("once", await S.undoMovement(db, id), /undone already/);
    ok(await I.voidInvoice(db, i3));
    ok(await B.removeBill(db, b2));
    check("a voided invoice's come back, a voided bill's go", (await there(candle)) === "24 for 68.00" && (await there(soap)) === "9 for 40.50", { was, now: [await there(candle), await there(soap)] });
    const after = await S.inventoryTie(db, await S.listItems(db));
    check("the closed books are as they were, and today's hold what is in stock", (await books(ago(8))) === frozen && after.stockCents === after.cashCents && after.stockCents === after.accrualCents, { frozen, then: await books(ago(8)), after });
    const back = await db.stockMovement.findFirstOrThrow({ where: { reversesId: id }, select: { journalEntryId: true } });
    refused("a reversal's entry can't be deleted by itself either", await deleteEntry(db, back.journalEntryId!), /Undo it on the item's page/);
    await setBooksLock(db, null);

    console.log("\n— entered out of order —");
    const late = ok(await S.saveItem(db, { name: "Wick", sku: null, unitPriceCents: 0 })).id;
    const put = (d: number, q: number, costCents: number) => S.addStock(db, { itemId: late, date: ago(d), quantityMilli: n(q), costCents, fromAccountId: supplies.id, clientReference: key() });
    ok(await put(30, 10, 10_00));
    ok(await put(5, 10, 30_00));
    check("a sale entered late costs what they cost by its day", ok(await S.recordSale(db, { itemId: late, date: ago(20), quantityMilli: n(10), clientReference: key() })).costCents === 10_00 && (await there(late)) === "10 for 30.00");
    const typo = ok(await S.saveItem(db, { name: "Jar", sku: null, unitPriceCents: 0 })).id;
    const jar = { itemId: typo, date: ago(6), quantityMilli: n(10), costCents: 1000_00, fromAccountId: supplies.id, clientReference: key() };
    ok(await S.addStock(db, jar));
    ok(await S.countStock(db, { itemId: typo, date: ago(5), countedMilli: n(12), clientReference: key() }));
    refused("a purchase counted from since can't be undone either", await S.undoMovement(db, (await S.itemMovements(db, typo, 9)).find((m) => m.kind === "PURCHASE")!.id), /has gone out or been counted since/);
    for (let k = 0; k < 3; k++) ok(await S.addStock(db, { ...jar, date: ago(4), quantityMilli: n(1_000_000), costCents: 1, clientReference: key() }));
    const none = { itemId: typo, date: ago(3), countedMilli: 0, clientReference: key() };
    const all3 = ok(await S.countStock(db, none)).differenceMilli;
    check("millions of them can be counted to none, and pressed again says so again", all3 === -n(3_000_012) && ok(await S.countStock(db, none)).differenceMilli === all3 && (await there(typo)) === "0 for 0.00", all3);
    let wrong = 0;
    for (let seed = 1; seed <= 4; seed++) {
      const g = seeded(seed);
      const id = ok(await S.saveItem(db, { name: `Odd ${seed}`, sku: null, unitPriceCents: 0 })).id;
      for (let k = 0; k < 14; k++) {
        const base = { itemId: id, date: ago(g.int(1, 60)), clientReference: key() };
        if (g.int(0, 2) > 0) await S.addStock(db, { ...base, quantityMilli: n(g.int(1, 20)), costCents: g.int(0, 90_00), fromAccountId: supplies.id });
        else await S.recordSale(db, { ...base, quantityMilli: n(g.int(1, 15)) });
      }
      const rows = await db.stockMovement.findMany({ where: { itemId: id }, orderBy: { date: "asc" }, select: { date: true, quantityMilli: true, costCents: true } });
      if (stockProblem("x", rows)) wrong++;
    }
    const odd = await S.inventoryTie(db, await S.listItems(db));
    check("entered in any order, no day is short or worth less than nothing, and the books hold what is there", wrong === 0 && odd.stockCents === odd.cashCents, odd);

    console.log("\n— the rest —");
    refused("an item with stock isn't archived", await S.removeItem(db, soap), /still 9 of Soap/);
    ok(await S.countStock(db, { itemId: soap, date: ago(0), countedMilli: 0, clientReference: key() }));
    check("counted to none, none of its value is left", (await there(soap)) === "0 for 0.00");
    check("then it is archived, its history kept", ok(await S.removeItem(db, soap)).mode === "archived" && !(await S.itemChoices(db)).some((i) => i.id === soap) && (await S.itemChoices(db, [soap])).some((i) => i.id === soap));
    refused("and can't be sold", await S.recordSale(db, { itemId: soap, date: ago(0), quantityMilli: n(1), clientReference: key() }), /archived/);
    const i4 = ok(await I.saveInvoice(db, invoice(24, { date: ago(0), dueDate: ago(0) }), { issue: true })).id;
    ok(await S.removeItem(db, candle));
    ok(await I.voidInvoice(db, i4));
    check("goods that come back to an archived item bring it back", (await S.listItems(db, { isArchived: false })).some((i) => i.id === candle && i.quantityMilli === n(24)));
    const corrected = await bankRow(db, bank.id, ago(50), -7_00, [[supplies.id, 7_00]], "WAX CO");
    const spend = async () => (await R.profitAndLoss(db, all.from, all.to)).totalExpense - (await nonCash(db, [all])).expense.all;
    const base = await spend();
    ok(await closeBooks(db, ago(49)));
    const wax = await db.journalLine.findFirstOrThrow({ where: { accountId: supplies.id, journalEntry: { transaction: { id: corrected } } }, select: { id: true } });
    const { entryId: moved } = ok(await reclassifyLine(db, wax.id, stockAcct));
    const atStock = await spend();
    ok(await reverseEntry(db, moved!));
    check("a purchase moved to Inventory after its books closed, and back, is spent once throughout", atStock === base && (await spend()) === base, { base, atStock });
    await setBooksLock(db, null);
    const unused = ok(await S.saveItem(db, { name: "Never", sku: null, unitPriceCents: 0 })).id;
    check("one never used is deleted", ok(await S.removeItem(db, unused)).mode === "deleted");
    const gone = await removeAccount(db, stockAcct);
    check("its account can't go while it has one", !gone.ok && /so it stays/.test(gone.error), gone);
    check(
      "another company can't see an item, move it, undo it or put it on a bill",
      (await S.listItems(other)).length === 1 && !(await S.recordSale(other, { itemId: candle, date: ago(0), quantityMilli: n(1), clientReference: key() })).ok && !(await S.undoMovement(other, id)).ok &&
        !(await S.saveItem(other, { name: "Mine", sku: null, unitPriceCents: 0 }, candle)).ok && !(await B.saveBill(other, { ...bill(1, 1_00), lines: [{ description: null, amountCents: 1_00, accountId: (await account(other, "6900")).id, itemId: candle, quantityMilli: n(1) }] })).ok
    );
    await deleteWorkspace(a.id);
    check("deleting the company takes its stock", (await db.item.count()) + (await db.stockMovement.count()) === 0);
  } finally {
    await clean();
    await systemDb.$disconnect();
  }
}

pure();
withDatabase()
  .catch((e) => {
    counts.fail++;
    console.error(e);
  })
  .finally(() => {
    console.log(`\n${counts.pass} passed, ${counts.fail} failed\n`);
    process.exit(counts.fail ? 1 : 0);
  });
