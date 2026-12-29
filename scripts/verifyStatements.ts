// Reconciling statements (lib/statements.ts): what is on an account, what ticks
// add up to, that it only finishes at zero, and that a tick outlives what
// replaces an entry or a row and says so when the books change under it.
//
//   pnpm run verify:statements
//
// The dates and the migration are pure and run in CI's `check`; the rest needs a
// local database (CI's db-check has one). The workspace is deleted afterwards.
import { local } from "./kit";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}
const on = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function pure() {
  console.log("\n— dates and the migration —");
  const { dayBeforeStatement, nextStatementEnd, statementDue } = await import("@/lib/statements");
  const next = (last: string | null, today: string) => iso(nextStatementEnd(last ? on(last) : null, on(today)));
  check("the first statement offered is the last month that is over", next(null, "2026-12-20") === "2026-11-30" && next(null, "2026-01-05") === "2025-12-31");
  check("a month's last day is followed by the next one's last", next("2026-01-31", "2026-12-20") === "2026-02-28" && next("2026-02-28", "2026-12-20") === "2026-03-31");
  check("one that ends mid-month keeps its day, or the month's last if it has no such day", next("2026-03-12", "2026-12-20") === "2026-04-12" && next("2026-01-30", "2026-12-20") === "2026-02-28");
  check("never a day to come", next("2026-11-30", "2026-12-20") === "2026-12-20");
  check("a statement starts after the one before it ended", iso(dayBeforeStatement(on("2026-11-30"))) === "2026-10-31" && iso(dayBeforeStatement(on("2026-11-12"))) === "2026-10-12");
  check(
    "one is due a month on from the last, and not while that month is running",
    !statementDue(on("2026-11-30"), on("2026-12-30")) && statementDue(on("2026-11-30"), on("2026-12-31")) && !statementDue(on("2026-12-12"), on("2026-12-31"))
  );
  const sql = readFileSync(join(__dirname, "../prisma/migrations/20261220200000_statement_reconciliation/migration.sql"), "utf8");
  check("both tables have their policy, and the lock wait is bounded", (sql.match(/ENABLE ROW LEVEL SECURITY/g) ?? []).length === 2 && (sql.match(/CREATE POLICY/g) ?? []).length === 2 && /SET lock_timeout/.test(sql));
}

const SLUG = "zz-statements-verify";
const OWNER = "zz-statements-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  // DATABASE_URL too: the years-of-rows check below runs ANALYZE as the owner.
  await assertLocalDatabase("verify:statements", ["APP_DATABASE_URL", "DATABASE_URL"]);
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const st = await import("@/lib/statements");
  const { bookFeedTransaction } = await import("@/lib/feedBooking");
  const { addTransaction, createManualEntry } = await import("@/lib/manual");
  const { deleteEntry, recategorizeLine } = await import("@/lib/journalEdits");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { pairTransfer, unpairTransfer } = await import("@/lib/transfers");
  const { mergeManualIntoFeed } = await import("@/lib/duplicates");
  const { closeChecks } = await import("@/lib/close");
  const { setBooksLock } = await import("@/lib/lock");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: SLUG } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Statements", ownerEmail: OWNER, profile: { entityType: "C_CORP", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const bank = (code: string, name: string, currency = "USD") => db.account.create({ data: { code, name, type: "ASSET", normalBalance: "DEBIT", isCash: true, currency } });
    const [first, second, euro] = [await bank("1100", "First Example"), await bank("1101", "Second Example"), await bank("1102", "Euro Example", "EUR")];
    const byCode = (code: string) => db.account.findFirstOrThrow({ where: { code } });
    const [sales, software, card] = [await byCode("4000"), await byCode("5000"), (await db.account.findFirst({ where: { code: "2000" } })) ?? (await db.account.create({ data: { code: "2000", name: "Card", type: "LIABILITY", normalBalance: "CREDIT" } }))];
    const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r as Extract<T, { ok: true }>;
    };
    let n = 0;
    const row = async (date: string, description: string, cents: number, at = first) => {
      const externalId = `csv-statements-${++n}`;
      const other = cents > 0 ? sales.id : software.id;
      await bookFeedTransaction(db, {
        externalId, source: "CSV", date: on(date), description, amountCents: cents, currency: "USD", rawPayload: { accountId: at.id, description, amountCents: cents },
        lines: cents > 0 ? [{ accountId: at.id, debitCents: cents }, { accountId: other, creditCents: cents }] : [{ accountId: other, debitCents: -cents }, { accountId: at.id, creditCents: -cents }],
      });
      const t = await db.transaction.findFirstOrThrow({ where: { externalId } });
      return { ...{ id: t.id, entryId: t.journalEntryId! }, key: `t:${t.id}` };
    };
    const work = async (id: string) => (await st.statementWork(db, id))!;
    const standing = async (accountId: string) => (await st.statementStandings(db)).find((s) => s.account.id === accountId)!;
    const refused = (r: { ok: boolean; error?: string }, re: RegExp) => !r.ok && re.test(r.error ?? "");

    console.log("\n— the first statement —");
    const opening = must(await createManualEntry(db, { date: on("2025-12-31"), memo: "Opening balance", lines: [{ accountId: first.id, debitCents: 100_000, creditCents: 0 }, { accountId: (await byCode("3950")).id, debitCents: 0, creditCents: 100_000 }] }));
    const jan = await row("2026-01-05", "JANUARY SALE", 50_000);
    const host = await row("2026-01-20", "HOSTING", -4_000);
    const cheque = await row("2026-01-30", "CHECK 101", -7_500);
    const feb = await row("2026-02-03", "FEBRUARY SALE", 20_000);
    const { id } = must(await st.startStatement(db, { accountId: first.id, endDate: on("2026-01-31"), endingCents: 146_000 }));
    let w = await work(id);
    check("it starts from zero with everything through its end date to tick, an entry with no transaction too", w.openingCents === 0 && w.previous === null && w.items.map((i) => i.amountCents).join() === "100000,50000,-4000,-7500" && w.items[0].key.startsWith("e:"), w.items);
    check("nothing is ticked, and the difference is the whole statement", w.tickedCents === 0 && w.differenceCents === 146_000);
    check("a second one can't start beside it", refused(await st.startStatement(db, { accountId: first.id, endDate: on("2026-02-28"), endingCents: 0 }), /under way/));
    must(await st.tickItems(db, id, { through: on("2025-12-31") }));
    must(await st.tickItems(db, id, { on: [jan.key, cheque.key, feb.key, "t:nobody"] }));
    w = await work(id);
    check("ticks add up, one dated after the statement or unknown passed over", w.items.filter((i) => i.ticked).length === 3 && w.differenceCents === 146_000 - 142_500, w);
    check("it can't finish with a difference", refused(await st.finishStatement(db, id), /\$35\.00 off the statement/) && (await work(id)).finishedAt === null);
    must(await st.tickItems(db, id, { on: [host.key], off: [cheque.key] }));
    must(await st.finishStatement(db, id));
    w = await work(id);
    check("at zero it finishes, and keeps what was on it", w.finishedAt !== null && w.differenceCents === 0 && w.items.length === 3 && w.tickedCents === 146_000, w);
    check("a finished one takes no more ticks", refused(await st.tickItems(db, id, { on: [cheque.key] }), /finished/) && refused(await st.discardStatement(db, id), /finished/));

    const listed = async () => (await st.statementStandings(db)).map((s) => s.account.code).join();
    const before = await listed();
    const clearing = (await db.account.findFirst({ where: { code: "1090" } })) ?? (await bank("1090", "Clearing"));
    must(await createManualEntry(db, { date: on("2026-01-02"), memo: "A conversion under way", lines: [{ accountId: clearing.id, debitCents: 100, creditCents: 0 }, { accountId: (await byCode("3950")).id, debitCents: 0, creditCents: 100 }] }));
    check("only accounts with something on them are offered, and a clearing account never", before === "1100" && (await listed()) === "1100", [before, await listed()]);

    console.log("\n— the next one —");
    check("not for days already reconciled, nor for a day to come", refused(await st.startStatement(db, { accountId: first.id, endDate: on("2026-01-31"), endingCents: 1 }), /reconciled through/) && refused(await st.startStatement(db, { accountId: first.id, endDate: on("2099-01-31"), endingCents: 1 }), /hasn't come/));
    const two = must(await st.startStatement(db, { accountId: first.id, endDate: on("2026-02-27"), endingCents: 1 })).id;
    must(await st.editStatement(db, two, { endDate: on("2026-02-28"), endingCents: 158_500 }));
    w = await work(two);
    check("it carries the last balance forward, with what was left over still to tick", w.openingCents === 146_000 && iso(w.previous!) === "2026-01-31" && w.items.map((i) => i.key).join() === [cheque.key, feb.key].join(), w);
    check("the one before can't be undone under it", refused(await st.undoStatement(db, id), /Discard the statement/));
    must(await st.tickItems(db, two, { only: true, through: on("2026-02-28"), except: [] }));
    must(await st.finishStatement(db, two));
    check("…nor once it is finished", refused(await st.undoStatement(db, id), /Undo the statement of Feb 28/));

    console.log("\n— through what replaces an entry, or a row —");
    const changed = async () => (await standing(first.id)).changed;
    check("nothing has changed yet", (await changed()).length === 0);
    const rebuilt = await rebuildJournalEntries(db);
    check("a rebuild, which writes every entry again, changes nothing reconciled", rebuilt.rebuilt > 0 && (await db.transaction.findUniqueOrThrow({ where: { id: jan.id } })).journalEntryId !== jan.entryId && (await changed()).length === 0, await changed());
    const hostEntry = await db.transaction.findUniqueOrThrow({ where: { id: host.id }, select: { journalEntry: { select: { lines: true } } } });
    must(await recategorizeLine(db, hostEntry.journalEntry!.lines.find((l) => l.accountId !== first.id)!.id, (await byCode("5900")).id));
    check("nor does another category", (await changed()).length === 0);

    const out = await row("2026-03-02", "TRANSFER OUT", -30_000);
    const into = await row("2026-03-04", "TRANSFER IN", 30_000, second);
    const firstMar = must(await st.startStatement(db, { accountId: first.id, endDate: on("2026-03-31"), endingCents: 128_500 })).id;
    const secondMar = must(await st.startStatement(db, { accountId: second.id, endDate: on("2026-03-31"), endingCents: 30_000 })).id;
    for (const s of [firstMar, secondMar]) must(await st.tickItems(db, s, { through: on("2026-03-31") }));
    must(await st.finishStatement(db, firstMar));
    const sides = async () => [(await work(firstMar)).changed.length, (await work(secondMar)).differenceCents, (await work(secondMar)).items.map((i) => `${i.key}|${iso(i.date)}|${i.ticked}`).join()];
    const apart = await sides();
    must(await pairTransfer(db, out.id, into.id));
    const paired = await sides();
    check("matching a transfer, one entry for two banks, keeps each bank's own row, day and tick", apart.join("/") === `0/0/${into.key}|2026-03-04|true` && paired.join("/") === apart.join("/"), [apart, paired]);
    must(await st.finishStatement(db, secondMar));
    must(await unpairTransfer(db, out.id));
    check("…and so does unmatching it", (await changed()).length === 0 && (await standing(second.id)).changed.length === 0);

    const typed = must(await addTransaction(db, { direction: "OUT", date: on("2026-04-02"), description: "Printer ink", amountCents: 4_200, fundsAccountId: first.id, categoryAccountId: software.id }));
    const apr = must(await st.startStatement(db, { accountId: first.id, endDate: on("2026-04-30"), endingCents: 124_300 })).id;
    must(await st.tickItems(db, apr, { through: on("2026-04-30") }));
    must(await st.finishStatement(db, apr));
    const feed = await row("2026-04-03", "PRINTER INK CO", -4_200);
    must(await mergeManualIntoFeed(db, typed.id));
    check("merging a typed payment into the bank's copy moves its tick", (await changed()).length === 0 && (await work(apr)).items.map((i) => i.key).join() === feed.key, [await changed(), typed.id, feed]);

    console.log("\n— what changed since —");
    const ready = async (through: string) => (await closeChecks(db, on("2026-01-01"), on(through))).find((c) => c.id === "statements");
    check("the close checklist says the statements stop short", (await ready("2026-05-31"))?.status === "todo" && /Second Example is reconciled through Mar 31, 2026 only/.test((await ready("2026-05-31"))!.detail), await ready("2026-05-31"));
    check("…and is content where they reach", (await ready("2026-03-31"))?.status === "ok", await ready("2026-03-31"));
    await db.journalLine.updateMany({ where: { journalEntryId: (await db.transaction.findUniqueOrThrow({ where: { id: jan.id } })).journalEntryId!, accountId: first.id }, data: { debitCents: 49_000 } });
    await db.journalEntry.update({ where: { id: opening.id }, data: { date: on("2026-06-01") } });
    const febEntry = (await db.transaction.findUniqueOrThrow({ where: { id: feb.id } })).journalEntryId!;
    must(await deleteEntry(db, febEntry));
    const found = await changed();
    check(
      "another amount, a day past the statement, and a removed row are each found, with what they were",
      found.length === 3 &&
        found.some((c) => c.key === jan.key && c.amountCents === 50_000 && c.now?.amountCents === 49_000 && iso(c.statement) === "2026-01-31") &&
        found.some((c) => c.key.startsWith("e:") && c.now !== null && iso(c.now.date) === "2026-06-01") &&
        found.some((c) => c.key === feb.key && c.now === null && c.description === "FEBRUARY SALE"),
      found
    );
    check("the close checklist says so", /First Example has 3 items changed/.test((await ready("2026-03-31"))?.detail ?? ""), await ready("2026-03-31"));
    must(await st.undoStatement(db, apr));
    w = await work(apr);
    check("undoing the last opens it with its ticks on", w.finishedAt === null && w.items.filter((i) => i.ticked).map((i) => i.key).join() === feed.key && w.differenceCents === 0, w);
    must(await st.discardStatement(db, apr));
    check("discarding it takes its ticks and nothing else", (await st.statementWork(db, apr)) === null && (await db.statementLine.count({ where: { itemKey: feed.key } })) === 0 && (await db.transaction.count({ where: { id: feed.id } })) === 1);

    console.log("\n— cards, other currencies, the closed period —");
    const charge = (externalId: string, date: string, cents: number, isPending = false) =>
      bookFeedTransaction(db, { externalId, source: "BREX_CARD", date: on(date), description: "CAFE", amountCents: cents, currency: "USD", rawPayload: {}, isPending, lines: [{ accountId: software.id, debitCents: cents }, { accountId: card.id, creditCents: cents }] });
    await charge("brex_s1", "2026-05-02", 9_000);
    await charge("brex_card_pending_s2", "2026-05-03", 1_111, true);
    must(await createManualEntry(db, { date: on("2026-05-10"), memo: "Card payment", lines: [{ accountId: card.id, debitCents: 5_000, creditCents: 0 }, { accountId: first.id, debitCents: 0, creditCents: 5_000 }] }));
    await setBooksLock(db, on("2026-05-31"));
    const cardMay = must(await st.startStatement(db, { accountId: card.id, endDate: on("2026-05-31"), endingCents: 4_000 })).id;
    w = await work(cardMay);
    check("on a card a charge adds to what is owed and a payment takes off; a pending one isn't on a statement", w.items.map((i) => i.amountCents).join() === "9000,-5000", w.items);
    must(await st.tickItems(db, cardMay, { through: on("2026-05-31") }));
    check("all of it works in a closed period", (await st.finishStatement(db, cardMay)).ok);
    await setBooksLock(db, null);
    const eur = (usd: number, native: number) => ({ accountId: euro.id, debitCents: usd, creditCents: 0, nativeCurrency: "EUR", nativeDebitCents: native, nativeCreditCents: 0, fxRateToUsd: usd / native });
    const { createJournalEntry } = await import("@/lib/journal");
    await createJournalEntry({ date: on("2026-05-04"), memo: "Euro sale", lines: [eur(11_000, 10_000), { accountId: sales.id, creditCents: 11_000 }] }, db);
    await createJournalEntry({ date: on("2026-05-05"), memo: "Rate difference", lines: [{ accountId: euro.id, debitCents: 70 }, { accountId: (await byCode("4950")).id, creditCents: 70 }] }, db);
    const euroMay = must(await st.startStatement(db, { accountId: euro.id, endDate: on("2026-05-31"), endingCents: 10_000 })).id;
    w = await work(euroMay);
    check("a foreign account is in its own money, without what moved in dollars alone", w.account.currency === "EUR" && w.items.map((i) => i.amountCents).join() === "10000", w.items);
    check("an income account has no statement", refused(await st.startStatement(db, { accountId: sales.id, endDate: on("2026-05-31"), endingCents: 0 }), /bank or card account/));

    console.log("\n— what takes an item's place —");
    const finish = async (accountId: string, end: string) => {
      const open = must(await st.startStatement(db, { accountId, endDate: on(end), endingCents: 0 })).id;
      must(await st.tickItems(db, open, { through: on(end) }));
      const now = await work(open);
      must(await st.editStatement(db, open, { endDate: on(end), endingCents: now.openingCents + now.tickedCents }));
      must(await st.finishStatement(db, open));
      return open;
    };
    const changedOn = async (accountId: string) => (await standing(accountId))?.changed ?? [];

    // Two accounts at one bank, one ledger account.
    const shared = await bank("1103", "Shared Example");
    const half = async (providerAccountId: string, date: string, cents: number) => {
      const r = await row(date, cents < 0 ? "TO SAVINGS" : "FROM CHECKING", cents, shared);
      await db.transaction.update({ where: { id: r.id }, data: { providerAccountId } });
      return r;
    };
    const [left, came] = [await half("checking", "2026-04-30", -10_000), await half("savings", "2026-05-02", 10_000)];
    const sharedApr = await finish(shared.id, "2026-04-30");
    must(await pairTransfer(db, left.id, came.id));
    const sharedMay = must(await st.startStatement(db, { accountId: shared.id, endDate: on("2026-05-31"), endingCents: 0 })).id;
    w = await work(sharedMay);
    check("a transfer between two accounts that share one here stays two rows", (await work(sharedApr)).changed.length === 0 && w.items.map((i) => `${i.key} ${i.amountCents}`).join() === `${came.key} 10000`, w);

    // A sweep filed onto the other bank, whose own row arrives later.
    const vault = await bank("1104", "Vault Example");
    const sweep = await row("2026-05-20", "SWEEP TO VAULT", -50_000);
    const sweepLines = await db.journalLine.findMany({ where: { journalEntry: { transaction: { id: sweep.id } } } });
    must(await recategorizeLine(db, sweepLines.find((l) => l.accountId !== first.id)!.id, vault.id));
    const vaultMay = await finish(vault.id, "2026-05-31");
    const arrived = await row("2026-05-21", "SWEEP RECEIVED", 50_000, vault);
    must(await pairTransfer(db, sweep.id, arrived.id));
    check("a row filed onto a bank hands its tick to that bank's own", (await changedOn(vault.id)).length === 0 && (await work(vaultMay)).items.map((i) => i.key).join() === arrived.key, await changedOn(vault.id));

    // The bank's copy of a payment already reconciled, ticked on the next statement.
    const dup = await bank("1105", "Twice Example");
    const hand = must(await addTransaction(db, { direction: "OUT", date: on("2026-04-28"), description: "Courier", amountCents: 2_500, fundsAccountId: dup.id, categoryAccountId: software.id }));
    const dupApr = await finish(dup.id, "2026-04-30");
    const copy = await row("2026-04-30", "COURIER CO", -2_500, dup);
    const dupMay = must(await st.startStatement(db, { accountId: dup.id, endDate: on("2026-05-31"), endingCents: -2_500 })).id;
    must(await st.tickItems(db, dupMay, { on: [copy.key] }));
    must(await mergeManualIntoFeed(db, hand.id));
    check("a merge keeps the finished statement's tick over the one under way", (await changedOn(dup.id)).length === 0 && (await work(dupApr)).items.map((i) => i.key).join() === copy.key && (await work(dupMay)).items.length === 0, [await changedOn(dup.id), await work(dupMay)]);

    // Declined after its month was closed: hidden, its entry kept and reversed.
    const { bookReversal } = await import("@/lib/journalEdits");
    await charge("brex_card_pending_s3", "2026-05-04", 8_000, true);
    const declined = await db.transaction.findFirstOrThrow({ where: { externalId: "brex_card_pending_s3" }, include: { journalEntry: { include: { lines: true } } } });
    await db.$tx(async (tx) => {
      await bookReversal(tx, declined.journalEntry!, on("2026-06-02"));
      await tx.transaction.update({ where: { id: declined.id }, data: { isIgnored: true } });
    });
    check("a pending charge that was declined leaves nothing to tick", (await st.unreconciledItems(db, (await standing(card.id)).account, on("2026-06-30"))).length === 0, await st.unreconciledItems(db, (await standing(card.id)).account, on("2026-06-30")));

    // A closed month's payment corrected onto the card, then the books reopened.
    const { reclassifyLine } = await import("@/lib/journalEdits");
    const paydown = await row("2026-05-25", "CARD PAYMENT", -1_500, second);
    await setBooksLock(db, on("2026-05-31"));
    const paydownLine = await db.journalLine.findFirstOrThrow({ where: { journalEntry: { transaction: { id: paydown.id } }, accountId: { not: second.id } } });
    must(await reclassifyLine(db, paydownLine.id, card.id));
    const correction = (await st.unreconciledItems(db, (await standing(card.id)).account, new Date()))[0];
    const cardNow = await finish(card.id, iso(new Date()));
    await setBooksLock(db, null);
    check("a correction folded into its line hands its tick over", correction?.key.startsWith("e:") && (await changedOn(card.id)).length === 0 && (await work(cardNow)).items.map((i) => i.key).join() === paydown.key, [correction, await changedOn(card.id)]);

    // A first statement with years behind it.
    const old = await bank("1106", "Years Example");
    const many = 20_000;
    await db.journalEntry.createMany({ data: Array.from({ length: many }, (_, i) => ({ id: `${ws.id}-y${i}`, date: new Date(on("2015-01-01").getTime() + (i % 3650) * 86_400_000), memo: `Old row ${i}` })) });
    for (let i = 0; i < many; i += 4_000) {
      const part = Array.from({ length: 4_000 }, (_, k) => `${ws.id}-y${i + k}`);
      await db.journalLine.createMany({ data: part.flatMap((journalEntryId) => [{ journalEntryId, accountId: old.id, debitCents: 100, creditCents: 0 }, { journalEntryId, accountId: sales.id, debitCents: 0, creditCents: 100 }]) });
    }
    // As autovacuum does within a minute of an import. Not the ticks, made a
    // moment before they are read: matching those in SQL took minutes here.
    const { PrismaClient } = await import("@prisma/client");
    const owner = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    await owner.$executeRawUnsafe('ANALYZE "JournalEntry", "JournalLine"');
    await owner.$disconnect();
    const years = Date.now();
    const oldId = await finish(old.id, "2026-05-31");
    console.log(`       ${many} rows ticked and finished in ${Date.now() - years} ms`);
    check("years of rows can be ticked and finished at once", (await standing(old.id)).finished[0].items === many && (await work(oldId)).tickedCents === many * 100);

    console.log("\n— two at once —");
    must(await st.tickItems(db, euroMay, { through: on("2026-05-31") }));
    const both = await Promise.all([st.finishStatement(db, euroMay), st.finishStatement(db, euroMay)]);
    check("two people finishing it: one does, the other is told", both.filter((r) => r.ok).length === 1, both);
    const starts = await Promise.all([1, 2].map(() => st.startStatement(db, { accountId: second.id, endDate: on("2026-05-31"), endingCents: 0 })));
    check("two starting the same account: one does, the other is told", starts.filter((r) => r.ok).length === 1 && starts.some((r) => refused(r, /under way/)), starts);

    const kept = await db.statementLine.count();
    await deleteWorkspace(ws.id);
    check("deleting the company takes its statements with it", kept > 0 && (await db.statementLine.count()) + (await db.statementReconciliation.count()) === 0);
  } finally {
    await cleanup();
    await systemDb.$disconnect();
  }
}

pure()
  .then(withDatabase)
  .then(() => {
    console.log(`\n${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
