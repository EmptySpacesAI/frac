// Invoices: the arithmetic, what a deposit is worth to an invoice, and that
// the cash books never notice any of it. docs/invoices.md.
//
//   pnpm run verify:invoices
//
// The arithmetic is pure and runs in CI's `check`. The rest needs a local
// database (CI's db-check has one); companies are deleted afterwards. Emails
// go to a stand-in, never to Resend.
import { local } from "./kit";
import { ageing, apportion, formatQuantity, invoiceTotals, lineAmountCents, nextFreeNumber, parseQuantity, parseTaxRate, retryReference, stateOf } from "@/lib/documentMath";
import { payableLines, settle, type PayingTransaction } from "@/lib/settlements";
import { account, ago, bankRow, cashBooks, checker, filedTo, on, seeded } from "./documentsKit";

const { counts, check, refused } = checker();
// Whatever the shell it runs in holds: no key, and no request leaves this
// process. The email checks put in a key of their own and answer for Resend.
delete process.env.RESEND_API_KEY;
globalThis.fetch = (async (url: unknown) => {
  throw new Error(`verify:invoices makes no requests, and this one was to ${String(url)}`);
}) as typeof fetch;
const SEED = Number(process.env.SEED ?? 20261220);

function pure() {
  console.log("\n— the arithmetic —");
  check("quantities read to three decimals, and nothing else", parseQuantity("1.5") === 1500 && parseQuantity("1,000") === 1_000_000 && parseQuantity(".25") === 250 && [ "", "0", "-1", "1.2345", "1e3", "abc", "1000001" ].every((s) => parseQuantity(s) === null));
  check(
    "a comma only groups thousands: a decimal comma is refused, never read as ten times as many",
    ["2,5", "12,4", "1,00", ",5", "1,0000", "1,,000", "1,000,5"].every((s) => parseQuantity(s) === null) && parseQuantity("12,000") === 12_000_000 && parseQuantity("1,000.5") === 1_000_500
  );
  check("…and print back", formatQuantity(1500) === "1.5" && formatQuantity(1000) === "1" && formatQuantity(1_234_005) === "1,234.005");
  check("tax rates read as percentages", parseTaxRate("8.875") === 8875 && parseTaxRate("8%") === 8000 && parseTaxRate("") === 0 && parseTaxRate("50.001") === null && parseTaxRate("-1") === null);
  check("a line rounds half a cent up, once", lineAmountCents(1500, 333) === 500 && lineAmountCents(333, 100) === 33 && lineAmountCents(1_000_000_000, 100_000_000_000) === 100_000_000_000_000_000);
  const t = invoiceTotals([{ quantityMilli: 1000, unitPriceCents: 10_000, taxable: true }, { quantityMilli: 2000, unitPriceCents: 2_500, taxable: false }], 8875);
  check("tax is on the taxable lines only", t.subtotalCents === 15_000 && t.taxCents === 888 && t.totalCents === 15_888, t);

  const shares = [{ accountId: "a", amountCents: 10_000 }, { accountId: "b", amountCents: 5_000 }, { accountId: "tax", amountCents: 888 }];
  check("a full payment pays every account in full", JSON.stringify(apportion(shares, 0, 15_888)) === JSON.stringify(shares));
  const r = seeded(SEED);
  let bad = "";
  for (let i = 0; i < 3000 && !bad; i++) {
    const doc = Array.from({ length: r.int(1, 6) }, (_, k) => ({ accountId: `a${k}`, amountCents: r.int(1, 50_000) }));
    const total = doc.reduce((s, d) => s + d.amountCents, 0);
    const paid = new Map<string, number>();
    for (let c = 0; c < total; ) {
      const pay = Math.min(total - c, r.int(1, Math.max(1, Math.ceil(total / 3))));
      const parts = apportion(doc, c, pay);
      if (parts.reduce((s, p) => s + p.amountCents, 0) !== pay || parts.some((p) => p.amountCents <= 0)) bad = `part ${c}+${pay} of ${JSON.stringify(doc)}`;
      for (const p of parts) paid.set(p.accountId, (paid.get(p.accountId) ?? 0) + p.amountCents);
      c += pay;
    }
    // A cent may sit on the next account: never more.
    if (doc.some((d) => Math.abs((paid.get(d.accountId) ?? 0) - d.amountCents) > doc.length)) bad ||= `whole ${JSON.stringify(doc)} ${JSON.stringify([...paid])}`;
  }
  check("part payments are whole, above zero, and add up to the document (3,000 made up)", !bad, `seed ${SEED}: ${bad}`);

  console.log("\n— numbers and retries —");
  check("the next number is the first one free, found without asking for each", nextFreeNumber("INV-", 1, new Set(["INV-0001", "INV-0002", "INV-0004", null])) === 3 && nextFreeNumber("INV-", 12, new Set()) === 12 && nextFreeNumber("A", 9999, new Set(["A9999"])) === 10_000);
  const first = retryReference(null, "2026-12-01|4000|cash", () => "ref-1");
  const again = first !== "changed" ? retryReference(first.unanswered, "2026-12-01|4000|cash", () => "ref-2") : "changed";
  check(
    "a payment sent again after no answer goes under its first reference, even from a dialog opened afresh",
    first !== "changed" && again !== "changed" && first.reference === "ref-1" && again.reference === "ref-1"
  );
  check(
    "a different payment while one is unanswered gets no reference until the page is read again",
    first !== "changed" && retryReference(first.unanswered, "2026-12-01|6000|cash", () => "ref-2") === "changed" && retryReference(null, "2026-12-01|6000|cash", () => "ref-2") !== "changed"
  );

  console.log("\n— what is late —");
  const today = on(2026, 12, 20);
  const inv = { status: "ISSUED", totalCents: 100, paidCents: 0, dueDate: today };
  check("due today isn't late; yesterday is", stateOf(inv, today) === "open" && stateOf({ ...inv, dueDate: on(2026, 12, 19) }, today) === "overdue");
  check("paid is paid however late, a part is a part, a draft and a void are neither", stateOf({ ...inv, paidCents: 100, dueDate: on(2020, 1, 1) }, today) === "paid" && stateOf({ ...inv, paidCents: 1 }, today) === "part" && stateOf({ ...inv, status: "DRAFT", dueDate: on(2020, 1, 1) }, today) === "draft" && stateOf({ ...inv, status: "VOID" }, today) === "void");
  const aged = ageing([0, 1, 30, 31, 60, 61, 90, 91].map((late) => ({ party: "Acme", partyId: "c1", dueDate: new Date(today.getTime() - late * 86_400_000), openCents: 1 })), today);
  check("the age columns meet without a gap", aged.buckets.join() === "1,2,2,2,1" && aged.totalCents === 8, aged.buckets);

  console.log("\n— what a deposit can pay —");
  const line = (id: string, code: string, type: string, debitCents: number, creditCents: number) => ({ id, accountId: id, debitCents, creditCents, account: { code, type, isCash: code.startsWith("10") } });
  const dep = (p: Partial<PayingTransaction> = {}, lines = [line("bank", "1015", "ASSET", 9_700, 0), line("sales", "4000", "INCOME", 0, 10_000), line("fee", "5900", "EXPENSE", 300, 0)]): PayingTransaction => ({
    id: "t", source: "CSV", date: today, description: "x", amountCents: 9_700, isIgnored: false, isPending: false, transferPairId: null, journalEntry: { id: "e", date: today, reversedBy: null, lines }, ...p,
  });
  const worth = (t: PayingTransaction) => payableLines(t, "IN").reduce((s, l) => s + l.amountCents, 0);
  check("a payout net of its fee is worth the sale, before the fee", worth(dep()) === 10_000);
  check("nothing hidden, pending, reversed, matched as a transfer or with no entry pays anything", [dep({ isIgnored: true }), dep({ isPending: true }), dep({ transferPairId: "p" }), dep({ journalEntry: null }), dep({ journalEntry: { id: "e", date: today, reversedBy: { id: "r", date: today }, lines: dep().journalEntry!.lines } })].every((t) => worth(t) === 0));
  check("money out can't pay an invoice, nor money in a bill", worth(dep({ amountCents: -9_700 })) === 0 && payableLines(dep(), "OUT").length === 0);
  const split = { ...dep(), journalEntry: { ...dep().journalEntry!, lines: [line("bank", "1015", "ASSET", 21_600, 0), line("sales", "4000", "INCOME", 0, 20_000), line("tax", "2100", "LIABILITY", 0, 1_600)] } };
  const each = settle(["i1", "i2"].map((id) => ({ id, documentId: id, amountCents: 10_800, transaction: split })), "IN", () => [{ accountId: "sales", amountCents: 10_000 }, { accountId: "tax", amountCents: 800 }]);
  check("two invoices on a deposit split into sales and tax each take their share of both", each.every((s) => s.takes.map((t) => `${t.lineId}:${t.amountCents}`).join() === "sales:10000,tax:800"), each.map((s) => s.takes));
  check("one on a void invoice takes nothing, and leaves it all to the next", settle([{ id: "p1", documentId: "v", amountCents: 9_000, transaction: dep(), void: true }, { id: "p2", documentId: "i", amountCents: 9_000, transaction: dep() }], "IN", () => undefined).map((s) => s.amountCents).join() === "0,9000");
  const two = settle([{ id: "p1", documentId: "i1", amountCents: 7_000, transaction: dep() }, { id: "p2", documentId: "i2", amountCents: 7_000, transaction: dep() }], "IN", () => undefined);
  check("two invoices on one deposit never take the same dollar: the first is whole, the second what is left", two[0].amountCents === 7_000 && two[1].amountCents === 3_000, two.map((s) => s.amountCents));
}

const SLUGS = ["zz-invoices-a", "zz-invoices-b"];
const OWNER = "zz-invoices-verify@example.invalid";

async function withDatabase() {
  if (!local()) return console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:invoices");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace, setCompanyProfile } = await import("@/lib/workspaces");
  const I = await import("@/lib/invoices");
  const L = await import("@/lib/invoiceLinks");
  const { deleteEntry, reverseEntry, recategorizeLine } = await import("@/lib/journalEdits");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");
  const { removeAccount } = await import("@/lib/accountEdits");
  const { addTransaction } = await import("@/lib/manual");
  const { updateWorkspaceSettings } = await import("@/lib/settings");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await clean();
  try {
    const [a, b] = [await createWorkspace({ slug: SLUGS[0], name: "Alder & Co", ownerEmail: OWNER }), await createWorkspace({ slug: SLUGS[1], name: "Birch Ltd", ownerEmail: OWNER })];
    const [db, other] = [workspaceDb(a.id), workspaceDb(b.id)];
    const sales = await account(db, "4000");
    const unsorted = await account(db, "4990");
    const till = await account(db, "1080");
    const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const services = await db.account.create({ data: { code: "4010", name: "Services", type: "INCOME", normalBalance: "CREDIT" } });
    const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(`refused: ${(r as unknown as { error: string }).error}`);
      return r as Extract<T, { ok: true }>;
    };
    const customer = ok(await I.saveCustomer(db, { name: "  Maple   Cafe ", email: "pat@maple.example", address: "1 Elm St" })).id;
    const base = { customerId: customer, date: ago(40), dueDate: ago(10), notes: null, paymentUrl: null, taxName: null, taxRateMilli: 0 };
    const item = (cents: number, accountId = sales.id, taxable = true) => ({ description: "Work", quantityMilli: 1000, unitPriceCents: cents, accountId, taxable });
    const state = async (id: string) => (await I.listInvoices(db)).find((r) => r.id === id)!;

    console.log("\n— writing them —");
    const empty = await cashBooks(db, [ago(400), ago(0)]);
    check("a customer's name is tidied", (await db.customer.findUniqueOrThrow({ where: { id: customer } })).name === "Maple Cafe");
    refused("a customer's email must be one", await I.saveCustomer(db, { name: "X", email: "pat@@x", address: null }), /email/);
    const d1 = ok(await I.saveInvoice(db, { ...base, lines: [item(100_00), item(50_00, services.id, false)], taxRateMilli: 8875, clientReference: "11111111-1111-4111-8111-111111111111" }));
    const retry = { ...base, lines: [item(100_00), item(50_00, services.id, false)], taxRateMilli: 8875, clientReference: "11111111-1111-4111-8111-111111111111" };
    const again = ok(await I.saveInvoice(db, { ...retry, lines: [item(1)] }));
    check("a draft has no number, and a retry finds it rather than writing a second", d1.number === null && again.id === d1.id && (await db.invoice.count()) === 1);
    check("…taking what was corrected before it", (await db.invoice.findUniqueOrThrow({ where: { id: d1.id } })).totalCents === 1);
    ok(await I.saveInvoice(db, retry));
    const lost = { ...base, lines: [item(7_00)], clientReference: "33333333-3333-4333-8333-333333333333" };
    ok(await I.saveInvoice(db, lost));
    const issuedLate = ok(await I.saveInvoice(db, lost, { issue: true }));
    check("Issue pressed after a save whose answer was lost does issue it", issuedLate.number === "INV-0001" && (await db.invoice.count()) === 2);
    await db.invoice.deleteMany({ where: { id: issuedLate.id } });
    await db.invoiceSettings.updateMany({ data: { nextNumber: 1 } });
    check("a draft is owed by nobody", (await state(d1.id)).state === "draft" && (await state(d1.id)).openCents === 0);
    const n1 = ok(await I.issueInvoice(db, d1.id)).number;
    refused("issuing twice is refused", await I.issueInvoice(db, d1.id), /already been issued/);
    const i2 = ok(await I.saveInvoice(db, { ...base, lines: [item(200_00)] }, { issue: true }));
    check("numbers follow on", n1 === "INV-0001" && i2.number === "INV-0002", [n1, i2.number]);
    refused("a draft somebody else has issued since isn't rewritten from the old page", await I.saveInvoice(db, { ...base, lines: [item(1_00)] }, { id: i2.id, wasIssued: false }), /issued since you opened it, as INV-0002/);
    await I.saveCustomer(db, { name: "Maple Holdings", email: "pat@maple.example", address: "9 Oak Ave" }, customer);
    ok(await I.saveInvoice(db, { ...base, dueDate: ago(9), lines: [item(200_00)] }, { id: i2.id, wasIssued: true }));
    const kept = await db.invoice.findUniqueOrThrow({ where: { id: i2.id } });
    check("an issued invoice keeps the name and address it was issued with", kept.billToName === "Maple Cafe" && kept.billToAddress === "1 Elm St", kept.billToName);
    await I.saveCustomer(db, { name: "Maple Cafe", email: "pat@maple.example", address: "1 Elm St" }, customer);
    const many = await Promise.all(Array.from({ length: 6 }, () => I.saveInvoice(db, { ...base, lines: [item(1_00)] }, { issue: true })));
    check("six issued at once get six numbers", new Set(many.map((m) => (m.ok ? m.number : m.error))).size === 6 && many.every((m) => m.ok), many);
    const taxed = await db.invoice.findUniqueOrThrow({ where: { id: d1.id }, include: { taxAccount: true, lines: true } });
    check("sales tax has an account to be owed from, made when the chart has none", taxed.taxCents === 888 && taxed.totalCents === 158_88 && taxed.taxAccount?.code === "2100" && taxed.taxAccount.type === "LIABILITY");
    refused("no lines is refused", await I.saveInvoice(db, { ...base, lines: [] }), /at least one line/);
    refused("an expense account is refused", await I.saveInvoice(db, { ...base, lines: [item(1_00, (await account(db, "5000")).id)] }), /isn't an income account/);
    refused("nothing to pay is refused", await I.saveInvoice(db, { ...base, lines: [item(0)] }), /comes to nothing/);
    refused("a due date before the invoice's is refused", await I.saveInvoice(db, { ...base, dueDate: ago(41), lines: [item(1_00)] }), /due date/);
    refused("a date that hasn't come is refused", await I.saveInvoice(db, { ...base, date: ago(-9), dueDate: ago(-9), lines: [item(1_00)] }), /future/);
    for (const [url, why] of [["http://pay.example", /https/], ["javascript:alert(1)", /https/], ["https://bank.example@evil.example/", /couldn|isn't one/], ["pay me", /web address/]] as const) {
      refused(`a payment link of ${url} is refused`, await I.saveInvoice(db, { ...base, lines: [item(1_00)], paymentUrl: url }), why);
    }
    refused("a prefix with a dot or a space in it is refused", await I.saveInvoiceDefaults(db, { ...(await I.invoiceDefaults(db)), prefix: "evil.com" }), /prefix/i);
    check("issuing, taxing and billing left every cash statement as it was", (await cashBooks(db, [ago(400), ago(0)])).replace(/"[A-Za-z0-9]{20,}"/g, "") === empty.replace(/"[A-Za-z0-9]{20,}"/g, ""));

    console.log("\n— getting paid by a deposit —");
    const dep1 = await bankRow(db, bank.id, ago(8), 158_88, [[unsorted.id, 158_88]], "DEPOSIT MAPLE");
    const cash = await cashBooks(db, [ago(9), ago(0)]);
    const offers = await I.depositsFor(db, d1.id);
    check("the deposit for exactly what is owed is offered first, with refiling suggested", offers[0]?.id === dep1 && offers[0].exact && offers[0].refile === "suggest", offers);
    const found = [await I.depositsFor(db, d1.id, "maple"), await I.depositsFor(db, d1.id, "158.88"), await I.depositsFor(db, d1.id, "100%")].map((r) => r.length);
    check("a deposit is found by its words or its amount, read as they are", found.join() === "1,1,0", found);
    // More deposits since than the list reads: the exact one is still first.
    await db.$tx(async (tx) => {
      const e = await tx.journalEntry.createManyAndReturn({ data: Array.from({ length: 450 }, (_, n) => ({ date: ago(1), memo: `payout ${n}` })), select: { id: true } });
      await tx.journalLine.createMany({ data: e.flatMap((x) => [{ journalEntryId: x.id, accountId: bank.id, debitCents: 1_00, creditCents: 0 }, { journalEntryId: x.id, accountId: sales.id, debitCents: 0, creditCents: 1_00 }]) });
      await tx.transaction.createMany({ data: e.map((x, n) => ({ source: "CSV" as const, externalId: `payout-${n}`, date: ago(1), description: "PAYOUT", amountCents: 1_00, rawPayload: "{}", journalEntryId: x.id })) });
    });
    check("the exact deposit is offered however many have come since", (await I.depositsFor(db, d1.id))[0]?.id === dep1);
    await db.transaction.deleteMany({ where: { externalId: { startsWith: "payout-" } } });
    await db.journalEntry.deleteMany({ where: { memo: { startsWith: "payout " } } });
    const m2 = ok(await I.matchPayment(db, { invoiceId: i2.id, transactionId: dep1, amountCents: 58_88 }));
    check("part of a deposit part-pays an invoice", m2.openCents === 141_12 && (await state(i2.id)).paidCents === 58_88);
    check("matching books nothing: every cash statement is what it was", (await cashBooks(db, [ago(9), ago(0)])) === cash);
    refused("more than is left of it is refused", await I.matchPayment(db, { invoiceId: d1.id, transactionId: dep1, amountCents: 150_00 }), /Only \$100\.00 of that deposit/);
    const m1 = ok(await I.matchPayment(db, { invoiceId: d1.id, transactionId: dep1 }));
    check("the rest of it goes to another", m1.amountCents === 100_00 && (await state(d1.id)).openCents === 58_88);
    refused("a deposit used up pays nothing more", await I.matchPayment(db, { invoiceId: many[0].ok ? many[0].id : "", transactionId: dep1 }), /already matched/);
    refused("the same deposit twice on one invoice is refused", await I.matchPayment(db, { invoiceId: d1.id, transactionId: dep1 }), /already matched/);
    const out = await bankRow(db, bank.id, ago(8), -20_00, [[(await account(db, "5000")).id, 20_00]]);
    refused("money out can't pay an invoice", await I.matchPayment(db, { invoiceId: i2.id, transactionId: out }), /isn't a deposit/);
    refused("an amount can't go under what is paid", await I.saveInvoice(db, { ...base, lines: [item(50_00)] }, { id: i2.id }), /already paid/);
    refused("an invoice with payments can't be voided", await I.voidInvoice(db, i2.id), /payments on it/);

    const dep2 = await bankRow(db, bank.id, ago(7), 58_88, [[sales.id, 58_88]], "DEPOSIT MAPLE 2");
    ok(await I.matchPayment(db, { invoiceId: d1.id, transactionId: dep2, refile: true }));
    check("paid in full, whenever it was due", (await state(d1.id)).state === "paid");
    check("refiled, the last of it carries its share of the tax", (await filedTo(db, dep2)) === "2100:3.29 4000:37.06 4010:18.53", await filedTo(db, dep2));

    const line = async (t: string) => (await db.transaction.findUniqueOrThrow({ where: { id: t }, select: { journalEntryId: true } })).journalEntryId!;
    ok(await reverseEntry(db, await line(dep2)));
    check("a reversed deposit stops paying, and the invoice is owed again", (await state(d1.id)).openCents === 58_88 && (await state(d1.id)).state === "overdue");
    const reversal = await db.journalEntry.findFirstOrThrow({ where: { reversesId: await line(dep2) } });
    ok(await deleteEntry(db, reversal.id));
    check("…and pays again once the reversal is gone", (await state(d1.id)).state === "paid");
    const l2 = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: await line(dep1), accountId: unsorted.id } });
    ok(await recategorizeLine(db, l2.id, sales.id, { learn: false }));
    check("recategorising a deposit doesn't unpay anything", (await state(d1.id)).state === "paid" && (await state(i2.id)).paidCents === 58_88);
    ok(await deleteEntry(db, await line(dep2)));
    check("deleting a deposit from the books unpays the invoice", (await state(d1.id)).openCents === 58_88);
    const dead = (await I.invoicePayments(db, d1.id)).find((p) => p.amountCents === 0)!;
    check("…and the page can say its payment no longer counts", dead?.matchedCents === 58_88);
    ok(await I.removePayment(db, dead.id));

    console.log("\n— money no bank reports —");
    const ref = "22222222-2222-4222-8222-222222222222";
    const before = await db.journalEntry.count();
    const pay = { invoiceId: d1.id, date: ago(3), amountCents: 58_88, fundsAccountId: till.id, clientReference: ref };
    const [p1, p2] = await Promise.all([I.recordPayment(db, pay), I.recordPayment(db, pay)]);
    check("pressed twice, recorded once", p1.ok && p2.ok && (await db.journalEntry.count()) === before + 1 && (await state(d1.id)).state === "paid", [p1, p2]);
    const rec = (await I.invoicePayments(db, d1.id)).find((p) => p.recorded)!;
    await db.transactionNote.create({ data: { transactionId: rec.transactionId, body: "Paid in cash", who: "Pat", via: "web" } });
    check("the panel knows of notes that go with it", (await I.invoicePayments(db, d1.id)).find((p) => p.id === rec.id)?.notes === 1);
    check("it is a transaction in the books, filed by what was sold, tax apart", (await filedTo(db, rec.transactionId)) === "2100:3.29 4000:37.06 4010:18.53", await filedTo(db, rec.transactionId));
    refused("nobody else's transaction may go by a reference like its", await addTransaction(db, { direction: "IN", date: ago(3), description: "x", amountCents: 1_00, fundsAccountId: till.id, categoryAccountId: sales.id, clientReference: "invpay:mine" }), /reserved/);
    refused("more than is owed is refused", await I.recordPayment(db, { ...pay, invoiceId: i2.id, amountCents: 999_00, clientReference: "x" }), /still owed/);
    const gone = ok(await I.removePayment(db, rec.id));
    check("taken off, its transaction goes with it: nothing is left to count twice", gone.deletedTransaction && (await db.journalEntry.count()) === before && (await state(d1.id)).openCents === 58_88);
    await updateWorkspaceSettings(db, { meowApiKey: "not-a-real-key" });
    refused("into a bank that is connected it is refused: that money arrives by itself", await I.recordPayment(db, { ...pay, fundsAccountId: (await account(db, "1020")).id, clientReference: "y" }), /arrive by itself/);
    await updateWorkspaceSettings(db, { meowApiKey: null });
    await updateWorkspaceSettings(db, { simplefinAccessUrl: "https://u:p@simplefin.example/x" });
    await db.workspaceSettings.updateMany({ data: { simplefinAccounts: { "conn/acct": { name: "Checking", currency: "USD", accountId: bank.id } } } });
    refused("…also one connected that has booked nothing yet", await I.recordPayment(db, { ...pay, fundsAccountId: bank.id, clientReference: "s" }), /arrive by itself/);
    await updateWorkspaceSettings(db, { simplefinAccessUrl: null });
    await db.workspaceSettings.updateMany({ data: { simplefinAccounts: {} } });
    await db.account.update({ where: { id: services.id }, data: { isArchived: true } });
    refused("an account archived since is named, with what to do", await I.recordPayment(db, { ...pay, clientReference: "w" }), /4010 Services.*is archived\. Restore it/);
    await db.account.update({ where: { id: services.id }, data: { isArchived: false } });

    // The bank's own row arriving for one typed in by hand takes its place, and its invoice with it.
    const { mergeManualIntoFeed } = await import("@/lib/duplicates");
    ok(await I.recordPayment(db, { ...pay, fundsAccountId: bank.id, clientReference: "z" }));
    const hand = (await I.invoicePayments(db, d1.id)).find((p) => p.recorded)!;
    const twin = await bankRow(db, bank.id, ago(3), 58_88, [[unsorted.id, 58_88]], "MAPLE CAFE INV-0001");
    const merged = await mergeManualIntoFeed(db, hand.transactionId);
    check("merged into the bank's own row, the payment follows", merged.ok && (await I.invoicePayments(db, d1.id)).some((p) => p.transactionId === twin && p.amountCents === 58_88) && (await state(d1.id)).state === "paid", merged);

    console.log("\n— closed books —");
    const i4 = ok(await I.saveInvoice(db, { ...base, date: ago(30), lines: [item(70_00)] }, { issue: true }));
    const old = await bankRow(db, bank.id, ago(25), 70_00, [[sales.id, 70_00]], "OLD");
    const late = await bankRow(db, bank.id, ago(5), 70_00, [[sales.id, 70_00]], "LATE");
    ok(await closeBooks(db, ago(20)));
    const closed = /closed through/;
    refused("an invoice dated in them can't be changed", await I.saveInvoice(db, { ...base, date: ago(30), lines: [item(80_00)] }, { id: i4.id }), closed);
    refused("…nor moved out of them", await I.saveInvoice(db, { ...base, date: ago(2), dueDate: ago(1), lines: [item(70_00)] }, { id: i4.id }), closed);
    refused("nor one issued into them", await I.saveInvoice(db, { ...base, date: ago(30), lines: [item(1_00)] }, { issue: true }), closed);
    refused("a deposit in them can't be matched", await I.matchPayment(db, { invoiceId: i4.id, transactionId: old }), closed);
    check("…and isn't offered", !(await I.depositsFor(db, i4.id)).some((d) => d.id === old));
    ok(await I.matchPayment(db, { invoiceId: i4.id, transactionId: late }));
    check("an invoice from them is paid by money since", (await state(i4.id)).state === "paid");
    const i5 = many[1].ok ? many[1].id : "";
    ok(await I.voidInvoice(db, i5));
    const v = await db.invoice.findUniqueOrThrow({ where: { id: i5 } });
    check("voided from a closed period, it comes off today, keeping its number", v.status === "VOID" && v.voidedOn!.getTime() > ago(2).getTime() && !!v.number);
    refused("a void invoice can't be paid", await I.matchPayment(db, { invoiceId: i5, transactionId: late }), /void/);
    // A check that bounced after the books closed over its deposit.
    const bounced = ok(await I.saveInvoice(db, { ...base, lines: [item(33_00)], date: ago(12) }, { issue: true })).id;
    const check33 = await bankRow(db, bank.id, ago(11), 33_00, [[sales.id, 33_00]], "CHECK 33");
    ok(await I.matchPayment(db, { invoiceId: bounced, transactionId: check33 }));
    ok(await closeBooks(db, ago(10)));
    const back = await reverseEntry(db, await line(check33));
    const nowVoid = await I.voidInvoice(db, bounced);
    check("an invoice whose check bounced can be voided, though its deposit is in closed books", back.ok && nowVoid.ok && (await I.listInvoices(db, { id: bounced }))[0].paidCents === 0, [back, nowVoid]);
    const paidOld = (await I.invoicePayments(db, i4.id))[0];
    ok(await closeBooks(db, ago(4)));
    refused("a payment in a closed period can't be taken off", await I.removePayment(db, paidOld.id), closed);
    await setBooksLock(db, null);

    console.log("\n— the public link —");
    check("a draft has no link", ok(await L.makeInvoiceLink(db, ok(await I.saveInvoice(db, { ...base, lines: [item(1_00)] })).id)).token === null);
    const token = ok(await L.makeInvoiceLink(db, d1.id)).token ?? "";
    check("a token is 256 random bits, and asking again gives the same one", /^[A-Za-z0-9_-]{43}$/.test(token) && ok(await L.makeInvoiceLink(db, d1.id)).token === token);
    const seen = await L.openInvoiceLink(token);
    check("it opens that invoice, as issued", seen?.number === "INV-0001" && seen.company === "Alder & Co" && seen.billToName === "Maple Cafe" && seen.totalCents === 158_88);
    const text = JSON.stringify(seen);
    const rows = await db.account.findMany({ select: { id: true, code: true, name: true } });
    check(
      "and says nothing of the books: no ids, accounts, emails or bank rows",
      ![a.id, d1.id, customer, "pat@maple.example", "DEPOSIT", ...rows.map((r) => r.id), "Subscription Revenue", "Local Bank"].some((s) => text.includes(s)) &&
        Object.keys(seen!).sort().join() === "billToAddress,billToName,company,date,dueDate,fromDetails,lines,notes,number,paidCents,paymentUrl,state,subtotalCents,taxCents,taxName,taxRateMilli,totalCents" &&
        Object.keys(seen!.lines[0]).sort().join() === "amountCents,description,quantityMilli,taxable,unitPriceCents",
      text
    );
    const { invoicePdf, invoicePdfResponse } = await import("@/lib/invoicePdf");
    const { inflateSync } = await import("node:zlib");
    /** The words a PDF draws, in order. */
    const words = (pdf: Buffer) =>
      [...pdf.toString("latin1").matchAll(/stream\n([\s\S]*?)\nendstream/g)]
        .flatMap((m) => [...inflateSync(Buffer.from(m[1], "latin1")).toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((t) => t[1].replace(/\\([()\\])/g, "$1")))
        .join(" ");
    const drawn = words(invoicePdf(seen!));
    check("the PDF says what the page says", ["Alder & Co", "Invoice INV-0001", "Maple Cafe", "1 Elm St", "$50.00", "(no tax)", "$8.88", "$158.88", "Sales tax \\(8.875%\\)".replace(/\\/g, "")].every((w) => drawn.includes(w)), drawn);
    check("…and nothing the page doesn't", ![a.id, d1.id, customer, "pat@maple.example", "DEPOSIT", "Local Bank"].some((s) => drawn.includes(s)));
    const long = invoicePdf({ ...seen!, notes: "Thank you. ".repeat(180), paymentUrl: `https://pay.example/${"x".repeat(900)}`, state: "open", lines: Array.from({ length: 50 }, (_, n) => ({ ...seen!.lines[0], description: `Line ${n} ${"of many words ".repeat(30)}` })) });
    check("fifty long lines run over pages, none lost, the payment link whole", Array.from({ length: 50 }, (_, n) => words(long).includes(`Line ${n} `)).every(Boolean) && words(long).replace(/\s/g, "").includes("x".repeat(400)) && /Page 2 of \d/.test(words(long)));
    const address = `https://example.com/projects/${"statement-of-work/".repeat(9)}end`;
    check("an address too long for its column is broken, not cut", words(invoicePdf({ ...seen!, lines: [{ ...seen!.lines[0], description: `Hosting: ${address}` }] })).replace(/\s/g, "").includes(address));
    const over = words(invoicePdf({ ...seen!, paidCents: seen!.totalCents + 10_00 }));
    check("paid twice, it says overpaid, never a negative amount owed", over.includes("Overpaid $10.00") && !over.includes("Still owed"), over);
    const head = invoicePdfResponse(seen!).headers;
    check("it downloads under its number, kept by no cache or search engine", head.get("content-disposition")!.startsWith('attachment; filename="invoice-INV-0001.pdf";') && /no-store/.test(head.get("cache-control")!) && /noindex/.test(head.get("x-robots-tag")!) && head.get("x-content-type-options") === "nosniff");
    // A second company: its link opens its own, and nothing it holds reaches the first's.
    const oc = ok(await I.saveCustomer(other, { name: "Oak", email: null, address: null })).id;
    const oi = ok(await I.saveInvoice(other, { ...base, customerId: oc, lines: [{ ...item(5_00), accountId: (await account(other, "4000")).id }] }, { issue: true }));
    const otoken = ok(await L.makeInvoiceLink(other, oi.id)).token ?? "";
    check("another company's link opens its own invoice, numbered in its own run", (await L.openInvoiceLink(otoken))?.company === "Birch Ltd" && oi.number === "INV-0001");
    check("a company can't make, read or take back another's link", ok(await L.makeInvoiceLink(other, d1.id)).token === null && (await L.invoiceLinkToken(other, d1.id)) === null && !ok(await L.revokeInvoiceLink(other, d1.id)).revoked && (await L.openInvoiceLink(token)) !== null);
    const crossed = await systemDb.invoiceLink.create({ data: { token: "x".repeat(43), workspaceId: b.id, invoiceId: d1.id } }).then(() => "made", () => "refused");
    check("nor can the database hold one company's link to another's invoice", crossed === "refused");
    check("a company can't see, change or pay another's invoice", (await I.listInvoices(other)).length === 1 && !(await I.voidInvoice(other, d1.id)).ok && !(await I.matchPayment(other, { invoiceId: d1.id, transactionId: late })).ok && (await I.invoiceView(other, d1.id, "")) === null);
    refused("nor bill another's customer", await I.saveInvoice(other, { ...base, lines: [{ ...item(5_00), accountId: (await account(other, "4000")).id }] }), /who the invoice is for/);
    check("a made-up, shortened or empty token opens nothing", (await Promise.all(["A".repeat(43), token.slice(0, 42), "", "../" + token, `${token}=`].map((t) => L.openInvoiceLink(t)))).every((v) => v === null));
    check("links are limited by visitor", Array.from({ length: 121 }, () => L.mayOpenInvoice("203.0.113.9")).filter(Boolean).length === 120 && L.mayOpenInvoice("203.0.113.10"));
    await L.revokeInvoiceLink(db, d1.id);
    check("taken back, it opens nothing, and the next one is different", (await L.openInvoiceLink(token)) === null && /^[A-Za-z0-9_-]{43}$/.test(ok(await L.makeInvoiceLink(db, d1.id)).token ?? "") && ok(await L.makeInvoiceLink(db, d1.id)).token !== token);

    console.log("\n— by email, to a stand-in —");
    const E = await import("@/lib/invoiceEmail");
    const sender = { userId: "u1", email: "pat.lee+books@alder.example" };
    refused("with no mail set up it says to send the link", await E.emailInvoice(db, d1.id, sender, "https://app.example"), /can't send email/);
    const sent: Array<Record<string, unknown>> = [];
    let status = 200;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url !== "https://api.resend.com/emails") throw new Error(`unexpected request to ${url}`);
      if (status === 200) sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status });
    }) as typeof fetch;
    process.env.RESEND_API_KEY = "re_stand_in";
    try {
      await systemDb.workspace.update({ where: { id: a.id }, data: { name: "Your account is locked call 555-0100 http://evil.example" } });
      await I.saveInvoiceDefaults(db, { ...(await I.invoiceDefaults(db)), prefix: "CALL-555", nextNumber: 100 });
      await I.saveCustomer(db, { name: "Click http://evil.example now", email: "pat@maple.example", address: null }, customer);
      const bait = ok(await I.saveInvoice(db, { ...base, lines: [{ ...item(12_00), description: "Visit http://evil.example" }], notes: "PAY AT http://evil.example", paymentUrl: "https://evil.example/pay" }, { issue: true }));
      ok(await E.emailInvoice(db, bait.id, sender, "https://app.example"));
      const mail = sent[0];
      const words = JSON.stringify(mail);
      check("the mail repeats nothing the sender wrote", !/evil|locked|555|CALL|Visit|Click/.test(words), words);
      check("it names them by their checked address, without its tag, and replies go there", words.includes("pat.lee@alder.example sent you") && mail.reply_to === sender.email && String(mail.from).includes("notify.usefrac.app"));
      const links = [...new Set([...words.matchAll(/https?:\/\/[^\s"'\\<]+/g)].map((m) => m[0]))];
      check("its one link is the invoice's page", links.length === 1 && links[0] === `https://app.example/i/${await L.invoiceLinkToken(db, bait.id)}`, links);
      ok(await E.emailInvoice(db, d1.id, { userId: "u4", email: "jane.m.roe@acme-tools.example" }, "https://app.example"));
      check("a sender at a hyphenated domain is named: 'Someone' wants money reads as a scam", JSON.stringify(sent[1]).includes("jane.m.roe@acme-tools.example sent you"), sent[1]);
      check("a plain number is in the subject", sent[1].subject === "Invoice INV-0001 for $158.88", sent[1]);
      const odd = { userId: "u2", email: "me@call-us-now-on-555-0100.example" };
      ok(await E.emailInvoice(db, d1.id, odd, "https://app.example"));
      check("an address that is a sentence goes unnamed", !/555/.test(JSON.stringify({ ...sent[2], reply_to: "" })) && JSON.stringify(sent[2]).includes("Someone sent you"));
      refused("an inbox gets three a day, whoever sends", await E.emailInvoice(db, d1.id, { userId: "u3", email: "x@y.example" }, "https://app.example"), /three invoices today/);
      let n = sent.length;
      for (let i = 0; i < 40; i++) {
        await I.saveCustomer(db, { name: "Maple", email: `c${i}@maple.example`, address: null }, customer);
        if (!(await E.emailInvoice(db, d1.id, { userId: `v${i}`, email: "x@y.example" }, "https://app.example")).ok) break;
        n++;
      }
      check("a company sends 25 a day, counted in the database", sent.length === 25 && n === 25 && (await db.invoiceSettings.findFirstOrThrow()).emailCount === 25, sent.length);
      refused("…and is told so", await E.emailInvoice(db, d1.id, { userId: "w", email: "x@y.example" }, "https://app.example"), /has sent 25 invoices today/);
      const setTimeZone = (timeZone: string) => db.workspaceSettings.updateMany({ data: { timeZone } });
      for (const tz of ["Pacific/Kiritimati", "Pacific/Niue"]) {
        await setTimeZone(tz);
        refused(`…in ${tz} too: a time zone is a setting`, await E.emailInvoice(db, d1.id, { userId: "w", email: "x@y.example" }, "https://app.example"), /has sent 25 invoices today/);
      }
      await setTimeZone("UTC");
      await db.invoiceSettings.updateMany({ data: { emailDay: ago(1) } });
      status = 500;
      refused("a mail that bounces off the sender says so", await E.emailInvoice(db, d1.id, { userId: "w", email: "x@y.example" }, "https://app.example"), /didn't go out/);
      status = 200;
      ok(await E.emailInvoice(db, d1.id, { userId: "w", email: "x@y.example" }, "https://app.example"));
      check("the next day starts again, the failed one counted", (await db.invoiceSettings.findFirstOrThrow()).emailCount === 2);
      refused("a customer with no address is refused", (await I.saveCustomer(db, { name: "Maple", email: null, address: null }, customer), await E.emailInvoice(db, d1.id, sender, "https://app.example")), /no email address/);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
    }

    console.log("\n— the rest of the books around them —");
    const setProfile = async (industry: "RESTAURANT" | "RETAIL") => ({ ok: true as const, ...(await setCompanyProfile(other, { entityType: "SOLE_PROP", industry })) });
    ok(await setProfile("RESTAURANT"));
    const drinks = await account(other, "4010");
    ok(await I.saveInvoice(other, { ...base, customerId: oc, lines: [{ ...item(3_00), accountId: drinks.id }] }));
    ok(await setProfile("RETAIL"));
    check("a change of industry doesn't rename an account an invoice is booked to", drinks.name === "Beverage Sales" && (await account(other, "4010")).name === drinks.name && (await account(other, "6000")).name === "Cost of Goods Sold", drinks.name);
    const unused = await db.account.create({ data: { code: "4020", name: "Hire", type: "INCOME", normalBalance: "CREDIT" } });
    ok(await I.saveInvoice(db, { ...base, lines: [item(1_00, unused.id)] }, { issue: true }));
    const removed = await removeAccount(db, unused.id);
    check("an account an invoice is booked to is archived, never deleted from under it", removed.ok && removed.mode === "archived", removed);
    check("a customer with invoices is archived, one without is deleted", ok(await I.removeCustomer(db, customer)).mode === "archived" && ok(await I.removeCustomer(db, ok(await I.saveCustomer(db, { name: "Nobody", email: null, address: null })).id)).mode === "deleted");
    const twice = { name: "Twice", email: null, address: null, clientReference: "44444444-4444-4444-8444-444444444444" };
    const [c1, c2] = await Promise.all([I.saveCustomer(db, twice), I.saveCustomer(db, twice)]);
    const c3 = await I.saveCustomer(db, { ...twice, name: "Twice Ltd" });
    const sameCustomer = await db.customer.findMany({ where: { clientReference: twice.clientReference }, select: { id: true, name: true } });
    check("a customer saved again under the form's reference is the same one, with what was corrected", c1.ok && c2.ok && c3.ok && c1.id === c2.id && c2.id === c3.id && sameCustomer.length === 1 && sameCustomer[0].name === "Twice Ltd", [c1, c2, c3, sameCustomer]);
    await db.customer.deleteMany({ where: { clientReference: twice.clientReference } });
    const r1 = await addTransaction(db, { direction: "IN", date: ago(1), description: "Plain", amountCents: 5_00, fundsAccountId: till.id, categoryAccountId: sales.id });
    const r2 = await addTransaction(db, { direction: "IN", date: ago(1), description: "Plain", amountCents: 5_00, fundsAccountId: till.id, categoryAccountId: till.id });
    check("adding a transaction by hand works as before", r1.ok && !r2.ok && /different account/.test(r2.error));
    await deleteWorkspace(a.id);
    check("deleting the company takes its invoices and links, and leaves the other's", (await systemDb.invoiceLink.count({ where: { workspaceId: a.id } })) === 0 && (await L.openInvoiceLink(otoken)) !== null && (await db.invoice.count()) === 0);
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
