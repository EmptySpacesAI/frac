// Classes, locations and tags (lib/labels.ts): that they stay on a transaction
// through everything that replaces its entry or the row itself, and that the
// P&L by class and by location adds up to the P&L.
//
//   pnpm run verify:classes
//
// The filter and the migration are pure and run in CI's `check`; the rest needs
// a local database (CI's db-check has one). The workspace is deleted afterwards.
import { local } from "./kit";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NO_LABEL } from "@/lib/labelKinds";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

async function pure() {
  console.log("\n— the filter and the migration —");
  const { labelFilter } = await import("@/lib/labels");
  check("no filter asks for nothing", JSON.stringify(labelFilter({})) === "{}");
  check(
    "a class, a location and a tag narrow together, and “none” is the rows without one",
    JSON.stringify(labelFilter({ classId: "c", locationId: NO_LABEL, tagId: "t" })) === JSON.stringify({ classId: "c", locationId: null, tags: { some: { labelId: "t" } } })
  );
  const sql = readFileSync(join(__dirname, "../prisma/migrations/20261220190000_labels/migration.sql"), "utf8");
  check("deleting a label clears its own column only, never workspaceId", /ON DELETE SET NULL \("classId"\)/.test(sql) && /ON DELETE SET NULL \("locationId"\)/.test(sql));
  check("both tables have their policy, and the lock wait is bounded", (sql.match(/ENABLE ROW LEVEL SECURITY/g) ?? []).length === 2 && (sql.match(/CREATE POLICY/g) ?? []).length === 2 && /SET lock_timeout/.test(sql));
}

const SLUG = "zz-classes-verify";
const OWNER = "zz-classes-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:classes");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const { archiveLabel, createLabel, labelCounts, labelFilter, listLabels, profitAndLossByLabel, renameLabel, setLabels } = await import("@/lib/labels");
  const { profitAndLoss } = await import("@/lib/reports");
  const { exportReport } = await import("@/lib/exports");
  const { bookFeedTransaction } = await import("@/lib/feedBooking");
  const { createManualEntry, addTransaction } = await import("@/lib/manual");
  const { reverseEntry, reclassifyLine } = await import("@/lib/journalEdits");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { pairTransfer, unpairTransfer } = await import("@/lib/transfers");
  const { manualTwins, mergeManualIntoFeed } = await import("@/lib/duplicates");
  const { settlePendingCardRows, syncBrex } = await import("@/lib/sync");
  const { setBooksLock } = await import("@/lib/lock");
  const { endOfDay } = await import("@/lib/period");
  const { VISIBLE_TRANSACTIONS } = await import("@/lib/transactions");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: SLUG } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Classes", ownerEmail: OWNER, profile: { entityType: "C_CORP", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const bank = (code: string, name: string) => db.account.create({ data: { code, name, type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const [chase, ally] = await Promise.all([bank("1100", "Chase"), bank("1101", "Ally")]);
    const byCode = (code: string) => db.account.findFirstOrThrow({ where: { code } });
    const [sales, software, meals] = await Promise.all([byCode("4000"), byCode("5000"), byCode("5600").catch(() => byCode("5400"))]);
    // A statement row: the one feed whose payload is a rebuild's whole input.
    let n = 0;
    const row = async (date: string, description: string, cents: number, category: string, on = chase) => {
      const externalId = `csv-classes-${++n}`;
      await bookFeedTransaction(db, {
        externalId,
        source: "CSV",
        date: new Date(date),
        description,
        amountCents: cents,
        currency: "USD",
        rawPayload: { accountId: on.id, description, amountCents: cents },
        lines:
          cents > 0
            ? [{ accountId: on.id, debitCents: cents }, { accountId: category, creditCents: cents }]
            : [{ accountId: category, debitCents: -cents }, { accountId: on.id, creditCents: -cents }],
      });
      return db.transaction.findFirstOrThrow({ where: { externalId }, include: { journalEntry: { include: { lines: true } } } });
    };
    const labelsOf = async (id: string) => {
      const t = await db.transaction.findUnique({ where: { id }, include: { class: true, location: true, tags: { include: { label: true } } } });
      return t ? [t.class?.name ?? "-", t.location?.name ?? "-", ...t.tags.map((x) => x.label.name).sort()].join("/") : "gone";
    };
    const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r as Extract<T, { ok: true }>;
    };
    const add = async (kind: "CLASS" | "LOCATION" | "TAG", name: string) => must(await createLabel(db, { kind, name })).id;

    console.log("\n— the lists —");
    const [retail, catering, austin] = [await add("CLASS", "  Retail   shop "), await add("CLASS", "Catering"), await add("LOCATION", "Austin")];
    const [event, rush] = [await add("TAG", "Trade show"), await add("TAG", "Rush")];
    check("a name is tidied", (await listLabels(db)).some((l) => l.name === "Retail shop"));
    const twice = await createLabel(db, { kind: "CLASS", name: "RETAIL SHOP" });
    check("the same name again is refused whatever the capitals", !twice.ok && /already a class called Retail shop/.test(twice.error), twice);
    check("…but another list may use it", (await createLabel(db, { kind: "TAG", name: "Catering" })).ok);
    check("an empty name and one past 60 characters are refused", !(await createLabel(db, { kind: "TAG", name: "  " })).ok && !(await createLabel(db, { kind: "TAG", name: "x".repeat(61) })).ok);
    const clash = await renameLabel(db, catering, "retail shop");
    const clashInTx = await db.$tx((tx) => renameLabel(tx, catering, "retail shop"));
    check("…in the same words inside a transaction, which is still usable after", !clash.ok && !clashInTx.ok && clashInTx.error === clash.error && /already a class called Retail shop/.test(clash.error), clashInTx);
    check("a rename onto another's name is refused, and its own in new capitals is not", !clash.ok && (await renameLabel(db, retail, "Retail Shop")).ok && (await renameLabel(db, retail, "Retail")).ok, clash);
    const old = await add("CLASS", "Old line");
    must(await archiveLabel(db, old, true));
    const again = await createLabel(db, { kind: "CLASS", name: "old LINE" });
    check("an archived name says to restore it", !again.ok && /archived class called Old line/.test(again.error), again);
    check("the pickers leave archived ones out", !(await listLabels(db)).some((l) => l.id === old) && (await listLabels(db, { archived: true })).some((l) => l.id === old && l.isArchived));

    console.log("\n— on a transaction —");
    const sale = await row("2026-03-02", "Order 1", 100_000, sales.id);
    const bill = await row("2026-03-03", "Figma", -5_000, software.id);
    const lunch = await row("2026-04-04", "Lunch", -2_000, meals.id);
    const set = await setLabels(db, { transactionIds: [sale.id], classId: retail, locationId: austin, addTagIds: [event, rush] });
    check("one row takes a class, a location and several tags", set.ok && set.changed === 1 && (await labelsOf(sale.id)) === "Retail/Austin/Rush/Trade show", await labelsOf(sale.id));
    const bulk = await setLabels(db, { transactionIds: [sale.id, bill.id], classId: catering, removeTagIds: [rush] });
    check("several at once: what is named changes, the rest stays", bulk.ok && bulk.changed === 2 && (await labelsOf(sale.id)) === "Catering/Austin/Trade show" && (await labelsOf(bill.id)) === "Catering/-", [await labelsOf(sale.id), await labelsOf(bill.id)]);
    const same = await setLabels(db, { transactionIds: [bill.id], classId: catering });
    check("setting what is already there changes nothing", same.ok && same.changed === 0, same);
    check("null takes it off", (await setLabels(db, { transactionIds: [bill.id], classId: null })).ok && (await labelsOf(bill.id)) === "-/-");
    const wrong = await setLabels(db, { transactionIds: [bill.id], classId: austin });
    check("a location can't be set as a class, nor a class as a tag", !wrong.ok && !(await setLabels(db, { transactionIds: [bill.id], addTagIds: [retail] })).ok && (await labelsOf(bill.id)) === "-/-", wrong);
    const archived = await setLabels(db, { transactionIds: [bill.id], classId: old });
    check("an archived one can't be set", !archived.ok && /archived/.test(archived.error), archived);
    const missing = await setLabels(db, { transactionIds: [bill.id, "nope"], classId: retail });
    check("one row gone, and none of them changes", !missing.ok && (await labelsOf(bill.id)) === "-/-", missing);
    check("nothing to change is refused", !(await setLabels(db, { transactionIds: [bill.id] })).ok && !(await setLabels(db, { transactionIds: [], classId: retail })).ok);

    console.log("\n— the closed period —");
    must(await setLabels(db, { transactionIds: [sale.id], classId: retail }));
    await setBooksLock(db, new Date("2026-03-31"));
    const closed = await setLabels(db, { transactionIds: [sale.id], classId: catering });
    check("a closed row's class can't change", !closed.ok && /closed through/.test(closed.error) && (await labelsOf(sale.id)).startsWith("Retail/"), closed);
    const mixed = await setLabels(db, { transactionIds: [sale.id, lunch.id], classId: catering });
    const half = await setLabels(db, { transactionIds: [sale.id], classId: catering, addTagIds: [rush] });
    check("on one closed row a tag isn't saved while its class is refused", !half.ok && !(await labelsOf(sale.id)).includes("Rush"), half);
    check("over several rows the closed ones are kept and counted", mixed.ok && mixed.changed === 1 && mixed.lockedRows === 1 && (await labelsOf(lunch.id)).startsWith("Catering"), mixed);
    check("tags can change there: no statement reads them", (await setLabels(db, { transactionIds: [sale.id], addTagIds: [rush] })).ok && /Rush/.test(await labelsOf(sale.id)));

    console.log("\n— the P&L by class and by location —");
    const year = [new Date("2026-01-01"), endOfDay(new Date("2026-12-31"))] as const;
    const everything = [new Date("2000-01-01"), endOfDay(new Date("2100-12-31"))] as const;
    const by = async (kind: "CLASS" | "LOCATION", range: readonly [Date, Date] = year) => {
      const r = await profitAndLossByLabel(db, range[0], range[1], kind);
      const at = (name: string) => r.totals.net[r.columns.findIndex((c) => c.name === name)];
      const whole = await profitAndLoss(db, range[0], range[1]);
      const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
      const adds =
        sum(r.totals.net) === whole.netIncome &&
        sum(r.totals.income) === whole.totalIncome &&
        [...whole.income, ...whole.expense].every((a) => [...r.income, ...r.expense].find((x) => x.id === a.id)?.total === a.amountCents);
      return { r, at, adds, whole };
    };
    // Closed, so this books a correcting entry dated today: no transaction of its own.
    const moved = await reclassifyLine(db, sale.journalEntry!.lines.find((l) => l.accountId === sales.id)!.id, (await byCode("4100")).id);
    const corrected = await by("CLASS", everything);
    const cashback = corrected.r.income.find((x) => x.code === "4100");
    check(
      "a reclassified sale keeps its class: the correction moves it between accounts, not out of Retail",
      moved.ok && corrected.adds && corrected.at("Retail") === 100_000 && cashback?.amounts[corrected.r.columns.findIndex((c) => c.name === "Retail")] === 100_000,
      [moved, corrected.r.columns, corrected.r.totals]
    );
    await setBooksLock(db, null);
    must(await createManualEntry(db, { date: new Date("2026-05-01"), memo: "Accrual", lines: [{ accountId: software.id, debitCents: 700, creditCents: 0 }, { accountId: (await byCode("2600")).id, debitCents: 0, creditCents: 700 }] }));
    const first = await by("CLASS");
    check("every column adds up to the P&L, account by account", first.adds, [first.r, first.whole]);
    check("Unassigned is last and holds what has no class, the hand-written entry with it", first.r.columns.at(-1)?.id === null && first.at("Unassigned") === -5_700 && first.r.noTransactionCents === -700, first.r);
    check("a class with no money in the period has no column", !first.r.columns.some((c) => c.name === "Old line") && first.r.columns.length === 3, first.r.columns);
    const places = await by("LOCATION");
    check("by location, the same books split the other way", places.adds && places.at("Austin") === 100_000 && places.at("Unassigned") === -7_700, places.r);
    must(await setLabels(db, { transactionIds: [bill.id], classId: retail }));
    must(await reverseEntry(db, bill.journalEntry!.id));
    const undone = await by("CLASS", everything);
    check("a reversal comes off the class it was booked to, not off Unassigned", undone.adds && undone.at("Retail") === 100_000 && undone.at("Unassigned") === -700, undone.r.totals);
    const csv = (await exportReport(db, SLUG, "pnl-by-class", { from: year[0], to: year[1] })).csv;
    check("it exports with the same columns", /^Section,Code,Account,Catering,Retail,Unassigned,Total\r\n/.test(csv), csv.slice(0, 120));
    const onAccrual = await exportReport(db, SLUG, "pnl-by-class", { from: year[0], to: year[1], basis: "accrual" }).then(() => "", (e: Error) => e.message);
    check("there is none on accrual, and it says why instead of handing over cash figures", /invoices and bills, which have neither/.test(onAccrual), onAccrual);
    check("archiving a class keeps its column", (await archiveLabel(db, catering, true)).ok && (await by("CLASS")).at("Catering") === -2_000);

    console.log("\n— through what replaces an entry, or the row —");
    must(await setLabels(db, { transactionIds: [lunch.id], locationId: austin, addTagIds: [event] }));
    const entryBefore = (await db.transaction.findUniqueOrThrow({ where: { id: lunch.id } })).journalEntryId;
    const rebuilt = await rebuildJournalEntries(db);
    const entryAfter = (await db.transaction.findUniqueOrThrow({ where: { id: lunch.id } })).journalEntryId;
    check("a rebuild writes new entries and the labels stay", rebuilt.rebuilt > 0 && entryBefore !== entryAfter && (await labelsOf(lunch.id)) === "Catering/Austin/Trade show", [rebuilt, await labelsOf(lunch.id)]);

    const out = await row("2026-06-01", "Transfer to savings", -50_000, software.id);
    const into = await row("2026-06-02", "Transfer from checking", 50_000, sales.id, ally);
    must(await setLabels(db, { transactionIds: [out.id], addTagIds: [rush] }));
    must(await setLabels(db, { transactionIds: [into.id], classId: retail, addTagIds: [event] }));
    must(await pairTransfer(db, out.id, into.id));
    const shown = await db.transaction.findFirstOrThrow({ where: { AND: [{ id: { in: [out.id, into.id] } }, VISIBLE_TRANSACTIONS] } });
    const other = shown.id === out.id ? into.id : out.id;
    check("matching a transfer hides one half with its labels, which no list then changes", (await labelsOf(other)) !== "-/-" && !(await setLabels(db, { transactionIds: [other], classId: null })).ok, await labelsOf(other));
    check("unmatching gives each half back its own", (await unpairTransfer(db, shown.id)).ok && (await labelsOf(out.id)) === "-/-/Rush" && (await labelsOf(into.id)) === "Retail/-/Trade show", [await labelsOf(out.id), await labelsOf(into.id)]);

    const hand = must(await addTransaction(db, { direction: "OUT", date: new Date("2026-07-01"), description: "Printer ink", amountCents: 4_200, fundsAccountId: chase.id, categoryAccountId: software.id }));
    must(await setLabels(db, { transactionIds: [hand.id], classId: retail, addTagIds: [rush] }));
    const feed = await row("2026-07-01", "PRINTER INK CO", -4_200, (await byCode("6900")).id);
    must(await setLabels(db, { transactionIds: [feed.id], addTagIds: [event] }));
    const twin = (await manualTwins(db)).get(hand.id);
    const merged = await mergeManualIntoFeed(db, hand.id);
    check("merging a hand-added row into the bank's moves its labels, beside the bank row's own", twin === feed.id && merged.ok && (await labelsOf(feed.id)) === "Retail/-/Rush/Trade show", [merged, await labelsOf(feed.id)]);

    const card = await db.account.findFirst({ where: { code: "2000" } });
    const cardAccount = card ?? (await db.account.create({ data: { code: "2000", name: "Card", type: "LIABILITY", normalBalance: "CREDIT" } }));
    const charge = (externalId: string, date: string, cents: number, isPending: boolean, description = "HOTEL 42") =>
      bookFeedTransaction(db, { externalId, source: "BREX_CARD", date: new Date(date), description, amountCents: cents, currency: "USD", rawPayload: {}, isPending, lines: [{ accountId: meals.id, debitCents: cents }, { accountId: cardAccount.id, creditCents: cents }] });
    await charge("brex_card_pending_x", "2026-08-01", 30_000, true);
    const pending = await db.transaction.findFirstOrThrow({ where: { externalId: "brex_card_pending_x" } });
    must(await setLabels(db, { transactionIds: [pending.id], classId: retail, addTagIds: [event] }));
    const res = { pendingRemoved: 0, errors: [] as string[] };
    const clock = new Date("2026-08-20T12:00:00Z");
    await settlePendingCardRows(db, new Set(), res, clock);
    check("a pending charge with a class and no file waits, hidden, for the settled one", (await db.transaction.findUnique({ where: { id: pending.id } }))?.isIgnored === true);
    await charge("brex_settled_x", "2026-08-03", 31_000, false);
    const settled = await db.transaction.findFirstOrThrow({ where: { externalId: "brex_settled_x" } });
    await settlePendingCardRows(db, new Set(), res, clock);
    check("…and the settled charge takes its labels", (await labelsOf(settled.id)) === "Retail/-/Trade show" && (await labelsOf(pending.id)) === "gone" && res.errors.length === 0, [await labelsOf(settled.id), res]);


    const tagged = async (externalId: string, date: string, cents: number, description: string) => {
      await charge(externalId, date, cents, true, description);
      const t = await db.transaction.findFirstOrThrow({ where: { externalId } });
      must(await setLabels(db, { transactionIds: [t.id], classId: retail, addTagIds: [event] }));
      return t;
    };
    const settledAs = async (externalId: string, date: string, cents: number, description: string) => {
      await charge(externalId, date, cents, false, description);
      return (await db.transaction.findFirstOrThrow({ where: { externalId } })).id;
    };
    await setBooksLock(db, new Date("2026-08-09"));
    await tagged("brex_card_pending_y", "2026-08-10", 2_500, "CORNER CAFE");
    const closedTwin = await settledAs("brex_settled_y", "2026-08-09", 2_500, "CORNER CAFE");
    await settlePendingCardRows(db, new Set(), res, clock);
    check("a settled charge in the closed period takes the tags and not the class", (await labelsOf(closedTwin)) === "-/-/Trade show", [await labelsOf(closedTwin), res]);
    // Closed while still pending: its class is in the closed month's figures.
    await setBooksLock(db, null);
    await tagged("brex_card_pending_w", "2026-08-05", 1_900, "BOOK SHOP");
    await setBooksLock(db, new Date("2026-08-09"));
    const bothClosed = await settledAs("brex_settled_w", "2026-08-05", 1_900, "BOOK SHOP");
    await settlePendingCardRows(db, new Set(), res, clock);
    check("…but keeps the class of a pending one closed with it, whose place it takes", (await labelsOf(bothClosed)) === "Retail/-/Trade show", [await labelsOf(bothClosed), res]);
    await setBooksLock(db, null);
    const rides = [await tagged("brex_card_pending_r1", "2026-08-06", 1_250, "CITY RIDES"), await tagged("brex_card_pending_r2", "2026-08-06", 1_250, "CITY RIDES")];
    must(await setLabels(db, { transactionIds: [rides[1].id], classId: null, removeTagIds: [event], addTagIds: [rush] }));
    const rideRows = [await settledAs("brex_settled_r1", "2026-08-06", 1_250, "CITY RIDES"), await settledAs("brex_settled_r2", "2026-08-06", 1_250, "CITY RIDES")];
    await settlePendingCardRows(db, new Set(), res, clock);
    const rideLabels = [await labelsOf(rideRows[0]), await labelsOf(rideRows[1])].sort();
    check("two charges alike that settle together each hand on their own labels", rideLabels.join() === "-/-/Rush,Retail/-/Trade show", [rideLabels, res]);
    await tagged("brex_card_pending_z", "2026-08-01", 2_099, "DECLINED SHOP");
    const stranger = await settledAs("brex_settled_z", "2026-08-15", 2_099, "UNRELATED VENDOR");
    await settlePendingCardRows(db, new Set(), res, clock);
    check("another vendor's charge of the same amount two weeks on takes nothing", (await labelsOf(stranger)) === "-/-", await labelsOf(stranger));

    // Disconnected and connected again while the charge is still pending.
    const back = await tagged("brex_card_pending_back", "2026-08-12", 7_700, "SLOW HOTEL");
    await settlePendingCardRows(db, new Set(), res, clock);
    const hidden = await db.transaction.findUniqueOrThrow({ where: { id: back.id } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const items = String(url).includes("/v1/expenses")
        ? [{ id: "back", expense_type: "CARD", payment_status: "PROCESSING", purchased_at: "2026-08-12T15:00:00Z", merchant: { raw_descriptor: "SLOW HOTEL" }, billing_amount: { amount: 7_700, currency: "USD" } }]
        : [];
      return new Response(JSON.stringify({ items, next_cursor: null }), { status: 200, headers: { "content-type": "application/json" } });
    };
    await bank("1010", "Brex Cash");
    const resynced = await syncBrex(db, "stand-in").finally(() => (globalThis.fetch = realFetch));
    const shownAgain = await db.transaction.findUniqueOrThrow({ where: { id: back.id } });
    check("a labelled pending charge that Brex still lists comes back with its labels", hidden.isIgnored && !shownAgain.isIgnored && shownAgain.journalEntryId !== null && (await labelsOf(back.id)) === "Retail/-/Trade show" && resynced.errors.length === 0 && res.errors.length === 0, [shownAgain, resynced.errors, res]);

    console.log("\n— finding them —");
    const found = async (f: Parameters<typeof labelFilter>[0]) => db.transaction.count({ where: { AND: [VISIBLE_TRANSACTIONS, labelFilter(f)] } });
    const [all, inRetail, none] = [await db.transaction.count({ where: VISIBLE_TRANSACTIONS }), await found({ classId: retail }), await found({ classId: NO_LABEL })];
    check("with a class, plus without one, is every row", inRetail > 0 && none > 0 && inRetail + none + (await found({ classId: catering })) === all, [all, inRetail, none]);
    check("the lists count what a filter finds", (await labelCounts(db)).get(retail) === inRetail && (await labelCounts(db)).get(event) === (await found({ tagId: event })));
    const end = await by("CLASS", everything);
    check("after all of it the columns still add up", end.adds && (await by("LOCATION", everything)).adds, end.r.totals);

    const tagRows = await db.transactionTag.count();
    await deleteWorkspace(ws.id);
    check("deleting the company takes its labels with it", tagRows > 0 && (await db.label.count()) + (await db.transactionTag.count()) === 0);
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
