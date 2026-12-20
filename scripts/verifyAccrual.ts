// The accrual view: the same books with the invoices and bills on top, always
// balanced, and the cash books never touched. docs/accrual.md.
//
//   pnpm run verify:accrual
//
// The arithmetic is worked by hand in the first company; the second is filled
// with whatever a seed makes of it, and only what must always hold is checked.
// They need a local database (CI's db-check has one); the pure half doesn't.
import { account, bankRow, cashBooks, checker, on, seeded } from "./documentsKit";
import { postingsOf } from "@/lib/accrual";
import type { Settlement } from "@/lib/settlements";
import { endOfDay, FAR_PAST, toInputDate } from "@/lib/period";

const { counts, check } = checker();

function pure() {
  console.log("\n— every amount on two accounts —");
  const line = (id: string, accountId: string, cents: number) => ({ id, accountId, debitCents: cents < 0 ? -cents : 0, creditCents: cents > 0 ? cents : 0, account: { code: "", type: "INCOME", isCash: false } });
  let uneven = 0;
  let wrongWay = 0;
  let money = 0;
  const r = seeded(7);
  for (let k = 0; k < 400; k++) {
    const day = () => on(2026, r.int(1, 12), r.int(1, 28));
    const docs = [0, 1, 2].map((i) => ({ id: `d${i}`, date: day(), voidedOn: r.int(0, 5) === 0 ? day() : null, shares: [{ accountId: "a", cents: r.int(1, 900) }, { accountId: "b", cents: r.int(0, 900) }] }));
    const settlements: Settlement[] = [0, 1, 2, 3].map((i) => {
      const date = day();
      const cents = r.int(1, 900);
      return {
        paymentId: `p${i}`, documentId: r.pick(docs).id, date, matchedCents: cents, amountCents: cents, takes: [{ lineId: `l${i}`, accountId: r.pick(["a", "c"]), amountCents: cents }],
        transaction: { id: `t${i}`, source: "CSV", date, description: "", amountCents: cents, isIgnored: false, isPending: false, transferPairId: null, journalEntry: { id: `e${i}`, date, reversedBy: r.int(0, 4) === 0 ? { id: "r", date: on(2027, 1, 1) } : null, lines: [line(`l${i}`, "c", cents)] } },
      };
    });
    const corrections = new Map([["l0", [{ id: "x", date: on(2027, 2, 1), n: 1, to: { id: "1", accountId: "b" }, from: { id: "2", accountId: "c" }, reversedOn: k % 2 ? on(2027, 3, 1) : null }]]]);
    const kind = r.pick([{ way: "IN", sign: 1, open: "accrual:receivable", early: "accrual:prepayments" }, { way: "OUT", sign: -1, open: "accrual:payable", early: "accrual:prepaid-bills" }] as const);
    const byDay = new Map<number, number>();
    const all = postingsOf(docs, settlements, corrections, kind);
    // Owed is never less than nothing, and neither is what came early, on any day.
    for (const [id, way] of [[kind.open, kind.sign], [kind.early, -kind.sign]] as const) {
      let at = 0;
      const mine = all.filter((p) => p.accountId === id).sort((x, y) => x.date.getTime() - y.date.getTime());
      mine.forEach((p, i) => {
        at += p.cents * way;
        if (at < 0 && mine[i + 1]?.date.getTime() !== p.date.getTime()) wrongWay++;
      });
    }
    for (const p of all) {
      byDay.set(p.date.getTime(), (byDay.get(p.date.getTime()) ?? 0) + p.cents);
      money += Math.abs(p.cents);
    }
    if ([...byDay.values()].some((x) => x !== 0)) uneven++;
  }
  check("each day's additions come to nothing, whatever the documents and payments", uneven === 0 && money > 0, uneven);
  check("and nobody is ever owed less than nothing", wrongWay === 0, wrongWay);
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUGS = ["zz-basis-a", "zz-basis-b"];
const OWNER = "zz-accrual-verify@example.invalid";

async function main() {
  if (!local()) return console.log("\n— skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:accrual");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const I = await import("@/lib/invoices");
  const B = await import("@/lib/bills");
  const R = await import("@/lib/reports");
  const { exportReport } = await import("@/lib/exports");
  const { profitAndLossCompared } = await import("@/lib/compare");
  const { reverseEntry, reclassifyLine } = await import("@/lib/journalEdits");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await clean();
  const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
    if (!r.ok) throw new Error(`refused: ${(r as unknown as { error: string }).error}`);
    return r as Extract<T, { ok: true }>;
  };
  try {
    const open = async (slug: string) => {
      const w = await createWorkspace({ slug, name: "Alder & Co", ownerEmail: OWNER });
      const db = workspaceDb(w.id);
      const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
      const gear = await db.account.create({ data: { code: "1510", name: "Equipment", type: "ASSET", normalBalance: "DEBIT" } });
      const customer = ok(await I.saveCustomer(db, { name: "Pat Doe", email: null, address: null }));
      const [sales, other, unsorted, soft, pro] = await Promise.all(["4000", "4900", "4990", "5000", "5800"].map((c) => account(db, c)));
      return { db, slug, bank, gear, customer: customer.id, sales, other, unsorted, soft, pro };
    };
    type Books = Awaited<ReturnType<typeof open>>;
    const invoice = async (c: Books, date: Date, cents: number, accountId: string, tax = 0) =>
      ok(await I.saveInvoice(c.db, {
        customerId: c.customer, date, dueDate: date, notes: null, paymentUrl: null, taxRateMilli: tax, taxName: null,
        lines: [{ description: "Work", quantityMilli: 1000, unitPriceCents: cents, accountId, taxable: tax > 0 }],
      }, { issue: true })).id;
    const bill = async (c: Books, date: Date, lines: Array<[string, number]>) =>
      ok(await B.saveBill(c.db, { vendorName: "Maple Supply", number: null, date, dueDate: date, notes: null, lines: lines.map(([accountId, amountCents]) => ({ description: null, accountId, amountCents })) })).id;
    /** Reversed, as of `date`: the app dates a reversal the day it is pressed. */
    const bounce = async (c: Books, entryId: string, date: Date) => {
      ok(await reverseEntry(c.db, entryId));
      await c.db.journalEntry.updateMany({ where: { reversesId: entryId }, data: { date } });
    };
    /** The accrual trial balance as "name:dollars", debits above zero. */
    const tb = async (c: Books, d: Date) => {
      const r = await R.trialBalance(c.db, endOfDay(d), "accrual");
      const bs = await R.balanceSheet(c.db, endOfDay(d), "accrual");
      if (!r.balanced || !bs.balanced) check(`balanced on ${toInputDate(d)}`, false, { r, bs });
      return Object.fromEntries(r.sections.flatMap((s) => s.rows.map((x) => [x.id.startsWith("accrual:") ? x.id.slice(8) : x.code, (x.debitBal - x.creditBal) / 100])));
    };
    const same = (name: string, got: Record<string, number>, want: Record<string, number>) => {
      const s = (o: Record<string, number>) => JSON.stringify(Object.entries(o).filter(([, v]) => v !== 0).sort(([x], [y]) => x.localeCompare(y)));
      check(name, s(got) === s(want), `got ${s(got)}\n       want ${s(want)}`);
    };
    const net = async (c: Books, from: Date, to: Date, basis: "cash" | "accrual") => (await R.profitAndLoss(c.db, from, endOfDay(to), basis)).netIncome / 100;

    console.log("\n— by hand —");
    const a = await open(SLUGS[0]);
    const { db } = a;
    const dates = [on(2025, 11, 30), on(2025, 12, 31), on(2026, 2, 28), on(2026, 12, 31)];
    // Invoiced $100 and $8 of tax in November; $60 in December, the rest in January.
    const tax = await invoice(a, on(2025, 11, 10), 100_00, a.sales.id, 8000);
    const d1 = await bankRow(db, a.bank.id, on(2025, 12, 20), 60_00, [[a.unsorted.id, 60_00]]);
    const d2 = await bankRow(db, a.bank.id, on(2026, 1, 15), 48_00, [[a.sales.id, 48_00]]);
    const before = await cashBooks(db, dates);
    ok(await I.matchPayment(db, { invoiceId: tax, transactionId: d1 }));
    ok(await I.matchPayment(db, { invoiceId: tax, transactionId: d2 }));
    const taxCode = (await db.invoice.findUniqueOrThrow({ where: { id: tax }, select: { taxAccount: { select: { code: true } } } })).taxAccount!.code;
    same("income and tax land on the invoice's day, against a receivable", await tb(a, on(2025, 11, 30)), { receivable: 108, "4000": -100, [taxCode]: -8 });
    same("a part payment clears part of it, and isn't income again", await tb(a, on(2025, 12, 31)), { receivable: 48, "1015": 60, "4000": -100, [taxCode]: -8 });
    check("the year it was paid in has none of it", (await net(a, on(2026, 1, 1), on(2026, 12, 31), "accrual")) === 0 && (await net(a, on(2026, 1, 1), on(2026, 12, 31), "cash")) === 48);
    same("and last year's is in retained earnings", await tb(a, on(2026, 2, 28)), { "1015": 108, "3900": -100, [taxCode]: -8 });
    check("the cash books read as they did", (await cashBooks(db, dates)) === before);

    // Billed $300 of software and a $700 machine on Mar 3, paid Apr 2 as one uncategorised payment.
    const b1 = await bill(a, on(2026, 3, 3), [[a.soft.id, 300_00], [a.gear.id, 700_00]]);
    const out = await bankRow(db, a.bank.id, on(2026, 4, 2), -1000_00, [[a.soft.id, 1000_00]]);
    ok(await B.matchPayment(db, { billId: b1, transactionId: out }));
    same("a cost lands on the bill's day, against a payable", await tb(a, on(2026, 3, 31)), { "1015": 108, "3900": -100, [taxCode]: -8, "5000": 300, "1510": 700, payable: -1000 });
    same("paid, it stands where the bill has it, not where the bank row was filed", await tb(a, on(2026, 4, 30)), { "1015": -892, "3900": -100, [taxCode]: -8, "5000": 300, "1510": 700 });

    // A deposit taken in May for work invoiced in June; a bill paid in May and dated June.
    const early = await bankRow(db, a.bank.id, on(2026, 5, 5), 500_00, [[a.sales.id, 500_00]]);
    const i2 = await invoice(a, on(2026, 6, 5), 500_00, a.sales.id);
    ok(await I.matchPayment(db, { invoiceId: i2, transactionId: early }));
    const ahead = await bankRow(db, a.bank.id, on(2026, 5, 6), -90_00, [[a.pro.id, 90_00]]);
    const b2 = await bill(a, on(2026, 6, 6), [[a.pro.id, 90_00]]);
    ok(await B.matchPayment(db, { billId: b2, transactionId: ahead }));
    const may = await tb(a, on(2026, 5, 31));
    check("money in before its invoice is owed to the customer, and out before its bill is prepaid", may.prepayments === -500 && may["prepaid-bills"] === 90 && !may["4000"] && !may["5800"] && !may.receivable && !may.payable, may);
    const june = await tb(a, on(2026, 6, 30));
    check("and earned and spent when the document comes", june["4000"] === -500 && june["5800"] === 90 && !june.prepayments && !june["prepaid-bills"] && !june.receivable && !june.payable, june);

    // Paid July 10, bounced August 4, paid again September 1.
    const i3 = await invoice(a, on(2026, 7, 1), 200_00, a.sales.id);
    const bad = await bankRow(db, a.bank.id, on(2026, 7, 10), 200_00, [[a.sales.id, 200_00]]);
    ok(await I.matchPayment(db, { invoiceId: i3, transactionId: bad }));
    const entry = (await db.transaction.findUniqueOrThrow({ where: { id: bad }, select: { journalEntryId: true } })).journalEntryId!;
    await bounce(a, entry, on(2026, 8, 4));
    const again = await bankRow(db, a.bank.id, on(2026, 9, 1), 200_00, [[a.sales.id, 200_00]]);
    ok(await I.matchPayment(db, { invoiceId: i3, transactionId: again }));
    const sales = async (d: Date) => {
      const t = await tb(a, d);
      return [t["4000"] ?? 0, t.receivable ?? 0].join();
    };
    check("a payment that bounced cleared it until it bounced, and the income counts once throughout", (await sales(on(2026, 7, 31))) === "-700,0" && (await sales(on(2026, 8, 31))) === "-700,200" && (await sales(on(2026, 9, 30))) === "-700,0", [await sales(on(2026, 7, 31)), await sales(on(2026, 8, 31)), await sales(on(2026, 9, 30))]);

    // Reclassified after its books closed: the correcting entry is dated later.
    const i4 = await invoice(a, on(2026, 9, 5), 70_00, a.sales.id);
    const filed = await bankRow(db, a.bank.id, on(2026, 9, 9), 100_00, [[a.unsorted.id, 100_00]]);
    ok(await I.matchPayment(db, { invoiceId: i4, transactionId: filed, amountCents: 70_00, refile: false }));
    ok(await closeBooks(db, on(2026, 9, 30)));
    const line = await db.journalLine.findFirstOrThrow({ where: { accountId: a.unsorted.id, journalEntry: { transaction: { id: filed } } }, select: { id: true } });
    const { entryId } = ok(await reclassifyLine(db, line.id, a.other.id));
    await db.journalEntry.update({ where: { id: entryId! }, data: { date: on(2026, 10, 5) }, select: { id: true } });
    const moved = await tb(a, on(2026, 10, 5));
    check("a correction booked after close moves only what no invoice explains", moved["4000"] === -770 && moved["4900"] === -30 && !moved["4990"] && !moved.receivable, moved);

    const [early3] = [await R.profitAndLossByMonth(db, on(2026, 10, 1), endOfDay(on(2026, 10, 31)), 24, "accrual")];
    const fix = await db.journalEntry.findUniqueOrThrow({ where: { id: entryId! }, select: { id: true } });
    await bounce(a, fix.id, on(2026, 11, 20));
    const reversed = await R.profitAndLossByMonth(db, on(2026, 10, 1), endOfDay(on(2026, 11, 30)), 24, "accrual");
    check("and reversed later, it had moved the rest until then, and no income comes or goes", reversed.totals.net.join() === "0,0" && early3.totals.net.join() === "0", reversed);

    const i5 = await invoice(a, on(2026, 10, 2), 40_00, a.sales.id);
    ok(await closeBooks(db, on(2026, 10, 31)));
    ok(await I.voidInvoice(db, i5));
    const [oct, later] = [await tb(a, on(2026, 10, 31)), await tb(a, on(2099, 12, 31))];
    check("voided after its books closed, it stays in them and comes off the day it was voided", oct.receivable === 40 && oct["4000"] === -810 && !later.receivable, { oct, later });
    await setBooksLock(db, null);
    // Paid, closed over, bounced, called off: the closed month has it as paid all along.
    const i6 = await invoice(a, on(2024, 1, 10), 25_00, a.sales.id);
    const check25 = await bankRow(db, a.bank.id, on(2024, 2, 5), 25_00, [[a.sales.id, 25_00]]);
    ok(await I.matchPayment(db, { invoiceId: i6, transactionId: check25 }));
    ok(await closeBooks(db, on(2024, 2, 28)));
    await bounce(a, (await db.transaction.findUniqueOrThrow({ where: { id: check25 }, select: { journalEntryId: true } })).journalEntryId!, on(2024, 3, 5));
    const closedMonth = JSON.stringify(await tb(a, on(2024, 2, 28)));
    ok(await I.voidInvoice(db, i6));
    check("voiding one whose check bounced doesn't move the closed month it was paid in", JSON.stringify(await tb(a, on(2024, 2, 28))) === closedMonth && /"4000":-25/.test(closedMonth), closedMonth);
    await setBooksLock(db, null);
    const gone = await invoice(a, on(2026, 11, 2), 40_00, a.sales.id);
    ok(await I.voidInvoice(db, gone));
    ok(await I.saveInvoice(db, { customerId: a.customer, date: on(2026, 11, 3), dueDate: on(2026, 11, 3), notes: null, paymentUrl: null, taxRateMilli: 0, taxName: null, lines: [{ description: "Draft", quantityMilli: 1000, unitPriceCents: 1_00, accountId: a.sales.id, taxable: false }] }, { issue: false }));
    const nov = await tb(a, on(2026, 11, 30));
    check("voided with its books open it never was, and neither is a draft", nov["4000"] === -810 && nov.receivable === 65, nov);

    const csv = async (basis?: "accrual") => exportReport(db, a.slug, "balance-sheet", { from: on(2000, 1, 1), to: endOfDay(on(2025, 11, 30)), basis });
    const [cashCsv, accrualCsv] = [await csv(), await csv("accrual")];
    check("the CSV says what the page says, and which books it is of", /Receivable on invoices/.test(accrualCsv.csv) && /balance-sheet-accrual/.test(accrualCsv.filename) && !/Receivable on invoices/.test(cashCsv.csv) && !/accrual/.test(cashCsv.filename), [cashCsv.filename, accrualCsv.filename]);
    const monthly = await exportReport(db, a.slug, "pnl-by-month", { from: FAR_PAST, to: endOfDay(on(2025, 12, 31)), basis: "accrual" });
    check("by month, All time starts with the first invoice, before any entry", monthly.csv.split("\n")[0].includes("Account,2024-01,2024-02"), monthly.csv.split("\n")[0]);
    const halves = { from: on(2026, 7, 1), to: endOfDay(on(2026, 12, 31)), presetId: "custom" as const };
    const beside = await profitAndLossCompared(db, halves, "accrual");
    const alone = [halves, ...beside.comparisons.map((c) => c.span)];
    const each = await Promise.all(alone.map(async (s) => (await R.profitAndLoss(db, s.from, s.to, "accrual")).netIncome));
    const apart = await exportReport(db, a.slug, "pnl-compared", { ...halves, basis: "accrual" });
    const cashApart = await exportReport(db, a.slug, "pnl-compared", halves);
    check("compared, each column is that period's own accrual P&L, in the file too", each.length === 3 && [beside.netIncome.amountCents, ...beside.netIncome.was].join() === each.join() && each[0] !== (await R.profitAndLoss(db, halves.from, halves.to)).netIncome && /compared-accrual/.test(apart.filename) && apart.csv.includes(`Net income,${(each[0] / 100).toFixed(2)},`) && !/accrual/.test(cashApart.filename) && cashApart.csv !== apart.csv, { each, beside: beside.netIncome });
    const y = await R.profitAndLossByMonth(db, on(2026, 1, 1), endOfDay(on(2026, 12, 31)), 24, "accrual");
    check("the months add up to the year", y.totals.net.reduce((s, x) => s + x, 0) / 100 === (await net(a, on(2026, 1, 1), on(2026, 12, 31), "accrual")));

    for (const seed of [11, 12, 13]) await anything(await open(SLUGS[1]), seed);

    /** Forty documents and forty bank rows, matched every which way. */
    async function anything(c: Books, seed: number) {
      console.log(`\n— whatever comes (seed ${seed}) —`);
      const r = seeded(seed);
      const day = () => on(2025, r.int(7, 18), r.int(1, 28));
      const ins: string[] = [];
      const outs: string[] = [];
      for (let k = 0; k < 20; k++) {
        const x = r.int(10, 900) * 100;
        ins.push(await bankRow(c.db, c.bank.id, day(), x, r.pick([[[c.sales.id, x]], [[c.unsorted.id, x]], [[c.sales.id, x + 300], [c.pro.id, -300]]] as Array<Array<[string, number]>>)));
        outs.push(await bankRow(c.db, c.bank.id, day(), -x, r.pick([[[c.soft.id, x]], [[c.gear.id, x - 500], [c.pro.id, 500]]] as Array<Array<[string, number]>>)));
      }
      const look = [on(2025, 9, 30), on(2025, 12, 31), on(2026, 3, 31), on(2026, 12, 31)];
      const cash = await cashBooks(c.db, look);
      const docs: Array<{ kind: "in" | "out"; id: string }> = [];
      for (let k = 0; k < 20; k++) {
        docs.push({ kind: "in", id: await invoice(c, day(), r.int(5, 900) * 100, r.pick([c.sales.id, c.other.id]), r.pick([0, 0, 8875])) });
        const two: Array<[string, number]> = [[c.soft.id, r.int(1, 400) * 100], [c.gear.id, r.int(1, 400) * 100]];
        docs.push({ kind: "out", id: await bill(c, day(), r.pick([two, [two[0]]])) });
      }
      let matched = 0;
      for (let k = 0; k < 60; k++) {
        const d = r.pick(docs);
        const amountCents = r.pick([undefined, r.int(1, 300) * 100]);
        const done = d.kind === "in" ? await I.matchPayment(c.db, { invoiceId: d.id, transactionId: r.pick(ins), amountCents }) : await B.matchPayment(c.db, { billId: d.id, transactionId: r.pick(outs), amountCents });
        if (done.ok) matched++;
      }
      check(`the cash books are as they were, after 40 documents and ${matched} matches`, matched > 15 && (await cashBooks(c.db, look)) === cash);
      // One of them bounces.
      const paying = (await c.db.invoicePayment.findFirstOrThrow({ select: { transaction: { select: { journalEntryId: true, date: true } } } })).transaction;
      await bounce(c, paying.journalEntryId!, on(2026, 8, 1));
      let balanced = true;
      for (const d of [...look, on(2026, 8, 31)]) {
        const [t, s] = [await R.trialBalance(c.db, endOfDay(d), "accrual"), await R.balanceSheet(c.db, endOfDay(d), "accrual")];
        if (!t.balanced || !s.balanced || t.totalDebit === 0) balanced = false;
      }
      check("accrual balances on every day looked at", balanced);
      const end = await R.balanceSheet(c.db, endOfDay(on(2030, 12, 31)), "accrual");
      const row = (id: string) => [...end.assets, ...end.currentLiabilities].find((x) => x.id === `accrual:${id}`)?.amountCents ?? 0;
      const [theirs, ours] = [await I.invoicesOwed(c.db), await B.billsOwed(c.db)];
      check("once every date has passed, the receivable is what customers owe and the payable what the company does", row("receivable") === theirs.totalCents && row("payable") === ours.totalCents && row("prepayments") === 0 && row("prepaid-bills") === 0 && theirs.totalCents > 0 && ours.totalCents > 0, { ar: row("receivable"), theirs: theirs.totalCents, ap: row("payable"), ours: ours.totalCents });
      const cashOn = async (d: Date, basis: "cash" | "accrual") => (await R.balanceSheet(c.db, endOfDay(d), basis)).assets.find((x) => x.code === "1015")?.amountCents;
      check("and the bank is the bank on either basis", (await Promise.all(look.map(async (d) => (await cashOn(d, "cash")) === (await cashOn(d, "accrual"))))).every(Boolean));
      await deleteWorkspace((await systemDb.workspace.findFirstOrThrow({ where: { slug: c.slug } })).id);
    }
  } finally {
    await clean();
    await systemDb.$disconnect();
  }
}

pure();
main()
  .catch((e) => {
    counts.fail++;
    console.error(e);
  })
  .finally(() => {
    console.log(`\n${counts.pass} passed, ${counts.fail} failed\n`);
    process.exit(counts.fail ? 1 : 0);
  });
