// Bills: what a payment is worth to one, and that the cash books never notice.
// docs/bills.md.
//
//   pnpm run verify:bills
//
// What a payment can pay is pure and runs in CI's `check`. The rest needs a
// local database (CI's db-check has one); companies are deleted afterwards.
import { local } from "./kit";
import { refiledLines } from "@/lib/documentPayments";
import { payableLines, settle, type PayingTransaction } from "@/lib/settlements";
import { account, ago, bankRow, cashBooks, checker, filedTo, on } from "./documentsKit";

const { counts, check, refused } = checker();

function pure() {
  console.log("\n— what a payment can pay —");
  const line = (id: string, code: string, type: string, debitCents: number, creditCents: number, isCash = false) => ({ id, accountId: id, debitCents, creditCents, account: { code, type, isCash } });
  const pay = (p: Partial<PayingTransaction> = {}, lines = [line("bank", "1015", "ASSET", 0, 10_300, true), line("rent", "5500", "EXPENSE", 10_000, 0), line("fee", "5900", "EXPENSE", 300, 0)]): PayingTransaction => ({
    id: "t", source: "CSV", date: on(2026, 12, 1), description: "x", amountCents: -10_300, isIgnored: false, isPending: false, transferPairId: null, journalEntry: { id: "e", date: on(2026, 12, 1), reversedBy: null, lines }, ...p,
  });
  const worth = (t: PayingTransaction) => payableLines(t, "OUT").reduce((s, l) => s + l.amountCents, 0);
  check("a payment is worth what it was spent on, its fee with it", worth(pay()) === 10_300);
  check(
    "a card charge pays a bill, whichever way its feed signs it",
    worth(pay({ source: "BREX_CARD", amountCents: 5_000 }, [line("c", "2000", "LIABILITY", 0, 5_000), line("e", "5000", "EXPENSE", 5_000, 0)])) === 5_000 &&
      worth(pay({ source: "RAMP", amountCents: -5_000 }, [line("c", "2010", "LIABILITY", 0, 5_000), line("e", "5000", "EXPENSE", 5_000, 0)])) === 5_000
  );
  check("a refund, a transfer, a pending charge and a reversed payment pay nothing", [pay({ amountCents: 10_300 }), pay({ transferPairId: "p" }), pay({ isPending: true }), pay({ journalEntry: { ...pay().journalEntry!, reversedBy: { id: "r", date: on(2026, 12, 2) } } })].every((t) => worth(t) === 0));
  check(
    "paying off a card or an owner pays no bill: what they were owed for did",
    ["2000", "2010", "2020", "2600"].every((code) => worth(pay({}, [line("bank", "1015", "ASSET", 0, 10_300, true), line("x", code, "LIABILITY", 10_300, 0)])) === 0)
  );
  // $500 from the bank: $200 back to an owner, $300 nobody had sorted, matched to a $300 bill for equipment.
  const mixed = pay({ amountCents: -50_000 }, [line("bank", "1015", "ASSET", 0, 50_000, true), line("owner", "2600", "LIABILITY", 20_000, 0), line("unsorted", "6900", "EXPENSE", 30_000, 0)]);
  const whole = refiledLines(mixed, "OUT", [{ lineId: "unsorted", accountId: "unsorted", amountCents: 30_000 }], [{ accountId: "gear", amountCents: 30_000 }]);
  const part = refiledLines(mixed, "OUT", [{ lineId: "unsorted", accountId: "unsorted", amountCents: 10_000 }], [{ accountId: "gear", amountCents: 10_000 }]);
  const filed = (ls: typeof whole) => ls.map((l) => `${l.accountId}:${l.amountCents}`).sort().join(" ");
  check(
    "filed by a bill's lines, what paid an owner back stays whole, and the parts still come to the payment",
    filed(whole) === "gear:30000 owner:20000" && filed(part) === "gear:10000 owner:20000 unsorted:20000" && [whole, part].every((ls) => ls.reduce((n, l) => n + l.amountCents, 0) === 50_000),
    { whole, part }
  );
  const s = settle([{ id: "p1", documentId: "b1", amountCents: 10_000, transaction: pay() }, { id: "p2", documentId: "b2", amountCents: 500, transaction: pay() }], "OUT", (id) => [{ accountId: id === "b1" ? "rent" : "fee", amountCents: 10_000 }]);
  check("two bills on one payment each take their own lines first, and never the same dollar", s[0].takes.map((t) => t.lineId).join() === "rent" && s[1].amountCents === 300, s);
}

const SLUGS = ["zz-bills-a", "zz-bills-b"];
const OWNER = "zz-bills-verify@example.invalid";

async function withDatabase() {
  if (!local()) return console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:bills");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const B = await import("@/lib/bills");
  const { documentRegisters } = await import("@/lib/exports");
  const { deleteEntry, reverseEntry } = await import("@/lib/journalEdits");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");
  const { mergeManualIntoFeed } = await import("@/lib/duplicates");
  const { removeAccount } = await import("@/lib/accountEdits");
  const { updateWorkspaceSettings } = await import("@/lib/settings");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await clean();
  try {
    const [a, b] = [await createWorkspace({ slug: SLUGS[0], name: "Alder & Co", ownerEmail: OWNER }), await createWorkspace({ slug: SLUGS[1], name: "Birch Ltd", ownerEmail: OWNER })];
    const [db, other] = [workspaceDb(a.id), workspaceDb(b.id)];
    const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const software = await account(db, "5000");
    const unsorted = await account(db, "6900");
    const founders = await account(db, "2600");
    const gear = await db.account.create({ data: { code: "1510", name: "Equipment", type: "ASSET", normalBalance: "DEBIT" } });
    const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(`refused: ${(r as unknown as { error: string }).error}`);
      return r as Extract<T, { ok: true }>;
    };
    const base = { vendorName: "Maple Supply", number: null as string | null, date: ago(40), dueDate: ago(10), notes: null };
    const line = (cents: number, accountId = software.id) => ({ description: null, amountCents: cents, accountId });
    const state = async (id: string) => (await B.listBills(db, { id }))[0];
    const entryOf = async (t: string) => (await db.transaction.findUniqueOrThrow({ where: { id: t }, select: { journalEntryId: true } })).journalEntryId!;

    console.log("\n— adding them —");
    const empty = await cashBooks(db, [ago(400), ago(0)]);
    const first = { ...base, vendorName: "  Maple   Supply ", number: "1044", lines: [line(100_00), line(900_00, gear.id)], clientReference: "11111111-1111-4111-8111-111111111111" };
    const b1 = ok(await B.saveBill(db, { ...first, lines: [line(1_00)] })).id;
    const again = ok(await B.saveBill(db, first));
    check("a retry finds the first one, with what was corrected", again.id === b1 && (await db.bill.count()) === 1 && (await state(b1)).totalCents === 1000_00 && (await state(b1)).vendorName === "Maple Supply");
    const twice = await Promise.all([1, 2].map(() => B.saveBill(db, { ...base, lines: [line(5_00)], clientReference: "22222222-2222-4222-8222-222222222222" })));
    check("pressed twice, added once", twice.every((r) => r.ok) && (await db.bill.count()) === 2, twice);
    refused("the same number from the same vendor is refused, whatever the capitals", await B.saveBill(db, { ...first, vendorName: "MAPLE supply", clientReference: undefined }), /bill 1044 is already here: \$1,000\.00/);
    check("another vendor may use it", (await B.saveBill(db, { ...first, vendorName: "Oak", clientReference: undefined })).ok);
    ok(await B.saveBill(db, { ...base, vendorName: "Pine", number: "2026-12", lines: [line(1_00)] }));
    check("a number is compared as it is, not as a pattern", (await B.saveBill(db, { ...base, vendorName: "Pine", number: "2026_12", lines: [line(1_00)] })).ok && (await B.saveBill(db, { ...base, vendorName: "P%", number: "2026-12", lines: [line(1_00)] })).ok && (await B.saveBill(db, { ...base, vendorName: "Pine", number: "12\\", lines: [line(1_00)] })).ok);
    const clearing = (await db.account.findFirst({ where: { code: "1095" } })) ?? (await db.account.create({ data: { code: "1095", name: "Ramp Payments Clearing", type: "ASSET", normalBalance: "DEBIT" } }));
    refused("so is the account Ramp's payments pass through", await B.saveBill(db, { ...base, lines: [line(1_00, clearing.id)] }), /isn't what a bill is for/);
    refused("an income account is refused", await B.saveBill(db, { ...base, lines: [line(1_00, (await account(db, "4000")).id)] }), /isn't what a bill is for/);
    refused("so is a bank", await B.saveBill(db, { ...base, lines: [line(1_00, bank.id)] }), /isn't what a bill is for/);
    refused("an amount of nothing is refused", await B.saveBill(db, { ...base, lines: [line(0)] }), /above zero/);
    refused("a due date before the bill's is refused", await B.saveBill(db, { ...base, dueDate: ago(41), lines: [line(1_00)] }), /due date/);
    check("adding bills left every cash statement as it was", (await cashBooks(db, [ago(400), ago(0)])).replace(/"[A-Za-z0-9]{20,}"/g, "") === empty.replace(/"[A-Za-z0-9]{20,}"/g, ""));

    console.log("\n— paying one —");
    const p1 = await bankRow(db, bank.id, ago(8), -1000_00, [[unsorted.id, 1000_00]], "ACH MAPLE SUPPLY");
    const into = await bankRow(db, bank.id, ago(8), 1000_00, [[(await account(db, "4000")).id, 1000_00]], "A DEPOSIT");
    const cash = await cashBooks(db, [ago(9), ago(0)]);
    const offers = await B.paymentsFor(db, b1);
    check("the payment for exactly what is owed is offered, the deposit for it never", offers[0]?.id === p1 && offers[0].refile === "suggest" && !offers.some((o) => o.id === into), offers);
    refused("a deposit can't pay a bill", await B.matchPayment(db, { billId: b1, transactionId: into }), /isn't a payment/);
    const part = ok(await B.matchPayment(db, { billId: b1, transactionId: p1, amountCents: 400_00 }));
    check("part of a payment part-pays it, and books nothing", part.openCents === 600_00 && (await state(b1)).state === "overdue" && (await cashBooks(db, [ago(9), ago(0)])) === cash);
    refused("it can't be deleted with a payment on it", await B.removeBill(db, b1), /payments on it/);
    refused("nor changed to less than was paid", await B.saveBill(db, { ...first, lines: [line(399_99)] }, b1), /already paid/);
    const held = (await B.billPayments(db, b1))[0];
    ok(await B.removePayment(db, held.id));
    check("taken off, the payment stays in the books", (await cashBooks(db, [ago(9), ago(0)])) === cash && (await state(b1)).paidCents === 0);
    ok(await B.matchPayment(db, { billId: b1, transactionId: p1, refile: true }));
    check("filed by the bill's own lines", (await filedTo(db, p1)) === "1510:900.00 5000:100.00" && (await state(b1)).state === "paid", await filedTo(db, p1));
    ok(await reverseEntry(db, await entryOf(p1)));
    check("a payment that is reversed stops paying, and the bill is owed again", (await state(b1)).openCents === 1000_00);
    ok(await deleteEntry(db, (await db.journalEntry.findFirstOrThrow({ where: { reversesId: await entryOf(p1) } })).id));

    const b2 = ok(await B.saveBill(db, { ...base, vendorName: "Oak", lines: [line(60_00)] })).id;
    const ref = { billId: b2, date: ago(3), amountCents: 60_00, fundsAccountId: founders.id, clientReference: "33333333-3333-4333-8333-333333333333" };
    const n = await db.journalEntry.count();
    const both = await Promise.all([B.recordPayment(db, ref), B.recordPayment(db, ref)]);
    const owed = await db.journalLine.aggregate({ where: { accountId: founders.id }, _sum: { creditCents: true } });
    check("an owner who paid personally is owed it, booked once however often it is pressed", both.every((r) => r.ok) && (await db.journalEntry.count()) === n + 1 && Number(owed._sum.creditCents) === 60_00 && (await state(b2)).state === "paid", both);
    ok(await B.removePayment(db, (await B.billPayments(db, b2))[0].id));
    check("taken off, it leaves the books too", (await db.journalEntry.count()) === n && (await state(b2)).paidCents === 0);
    await updateWorkspaceSettings(db, { meowApiKey: "not-a-real-key" });
    refused("from a bank that is connected it is refused: it arrives by itself", await B.recordPayment(db, { ...ref, fundsAccountId: (await account(db, "1020")).id, clientReference: "x" }), /arrive by itself/);
    await updateWorkspaceSettings(db, { meowApiKey: null });
    ok(await B.recordPayment(db, { ...ref, fundsAccountId: bank.id, clientReference: "y" }));
    const hand = (await B.billPayments(db, b2))[0];
    const twin = await bankRow(db, bank.id, ago(3), -60_00, [[unsorted.id, 60_00]], "OAK");
    const merged = await mergeManualIntoFeed(db, hand.transactionId);
    check("merged into the bank's own row, the payment follows", merged.ok && (await B.billPayments(db, b2))[0].transactionId === twin && (await state(b2)).state === "paid", merged);

    console.log("\n— the file —");
    const pdf = new TextEncoder().encode("%PDF-1.7 a bill");
    const up = (billId: string, filename: string, bytes: Uint8Array, to = db) => B.attachBillFile(to, { billId, filename, bytes, uploadedByUserId: null });
    refused("only what a browser shows inertly is kept, by its own bytes", await up(b1, "bill.pdf", new TextEncoder().encode("<script>alert(1)</script>")), /PDF, PNG, JPEG or WebP/);
    refused("an empty file is refused", await up(b1, "bill.pdf", new Uint8Array()), /empty/);
    check("a name is made the file's own type", ok(await up(b1, "../../bill.pdf.hta", pdf)).filename === "bill.pdf");
    ok(await up(b1, "second.pdf", new TextEncoder().encode("%PDF-1.7 another")));
    const stored = await B.billFile(db, b1);
    check("another takes its place", stored?.filename === "second.pdf" && Buffer.from(stored.bytes).toString() === "%PDF-1.7 another" && (await db.billFile.count()) === 1);
    refused("another company can't put a file on it", await up(b1, "x.pdf", pdf, other), /Bill not found/);
    check("nor read it, change it, pay it or see it", (await B.billFile(other, b1)) === null && !(await B.removeBill(other, b1)).ok && !(await B.matchPayment(other, { billId: b1, transactionId: p1 })).ok && (await B.listBills(other)).length === 0);

    const [register] = (await documentRegisters(db, "zz", { from: ago(400), to: ago(0) })).filter((f) => /-bills-/.test(f.filename));
    check("the year-end download has every bill, line by line", /^Maple Supply,1044,.*,issued,1000\.00,1000\.00,,100\.00,5000,/m.test(register.csv) && /^Maple Supply,1044,.*,issued,,,,900\.00,1510,Equipment/m.test(register.csv), register.csv);
    check("and a company with none gets no file", (await documentRegisters(other, "zz", { from: ago(400), to: ago(0) })).length === 0);

    console.log("\n— closed books —");
    ok(await closeBooks(db, ago(20)));
    const closed = /closed through/;
    const b3 = await B.saveBill(db, { ...base, lines: [line(1_00)] });
    refused("a bill can't be added to them", b3, closed);
    refused("nor changed in them, nor moved out of them", await B.saveBill(db, { ...first, date: ago(2), dueDate: ago(1) }, b1), closed);
    refused("its file can't be replaced", await up(b1, "third.pdf", pdf), closed);
    refused("nor removed", await B.removeBillFile(db, b1), closed);
    check("a first file can still be added", (await up(b2, "late.pdf", pdf)).ok);
    ok(await B.removePayment(db, (await B.billPayments(db, b2))[0].id));
    const gone = ok(await B.removeBill(db, b2));
    const v = await db.bill.findUniqueOrThrow({ where: { id: b2 }, select: { status: true, voidedOn: true } });
    check("a bill in them is voided, as of today, not deleted", gone.mode === "voided" && v.status === "VOID" && v.voidedOn!.getTime() > ago(2).getTime(), v);
    refused("a void bill can't be paid", await B.matchPayment(db, { billId: b2, transactionId: twin }), /void/);
    await setBooksLock(db, null);
    const b4 = ok(await B.saveBill(db, { ...base, lines: [line(9_00)] })).id;
    ok(await up(b4, "four.pdf", pdf));
    check("with its day open it is deleted, its file with it", ok(await B.removeBill(db, b4)).mode === "deleted" && (await db.billFile.count({ where: { billId: b4 } })) === 0);

    const elm = ok(await B.saveBill(db, { ...base, vendorName: "Elm", lines: [line(300_00)] })).id;
    const shared = await bankRow(db, bank.id, ago(6), -500_00, [[founders.id, 200_00], [unsorted.id, 300_00]], "ACH ELM AND AN OWNER");
    const offered = (await B.paymentsFor(db, elm)).find((o) => o.id === shared);
    const matched = await B.matchPayment(db, { billId: elm, transactionId: shared, refile: true });
    check(
      "a payment that also paid an owner back is filed by the bill's lines, the owner's part left where it was",
      offered?.exact === true && offered.refile === "suggest" && matched.ok && (await filedTo(db, shared)) === "2600:200.00 5000:300.00" && (await state(elm)).state === "paid",
      { offered, matched, filed: await filedTo(db, shared) }
    );

    console.log("\n— what is owed —");
    await db.bill.deleteMany({});
    for (const [name, late, cents] of [["Maple Supply", -5, 10_00], ["maple supply", 45, 20_00], ["Oak", 100, 5_00]] as const) ok(await B.saveBill(db, { ...base, vendorName: name, date: ago(120), dueDate: ago(late), lines: [line(cents)] }));
    const aged = await B.billsOwed(db);
    check("by vendor, whatever the capitals, and by how late", aged.totalCents === 35_00 && aged.rows.length === 2 && aged.rows[0].totalCents === 30_00 && aged.buckets.join() === "1000,0,2000,0,500", aged);
    const spare = await db.account.create({ data: { code: "5999", name: "Spare", type: "EXPENSE", normalBalance: "DEBIT" } });
    ok(await B.saveBill(db, { ...base, lines: [line(1_00, spare.id)] }));
    const removed = await removeAccount(db, spare.id);
    check("an account a bill is booked to is archived, never deleted from under it", removed.ok && removed.mode === "archived", removed);
    await deleteWorkspace(a.id);
    check("deleting the company takes its bills", (await db.bill.count()) === 0);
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
