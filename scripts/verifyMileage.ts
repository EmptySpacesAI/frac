/**
 * Verifies the mileage log (docs/loans-and-deductions.md): the IRS's rate for
 * each day, what a trip comes to, booking a month's trips once and to the right
 * account for the kind of business, undoing it, and the closed period. The
 * first half is pure; the second writes to throwaway companies and runs only
 * against a local database.
 *
 * Run: pnpm run verify:mileage
 */
import { local } from "./kit";
import { formatMiles, parseMiles, rateOn, ratesIn, tripCents } from "@/lib/mileageRates";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ""}`);
  }
}

const on = (s: string) => new Date(`${s}T00:00:00.000Z`);

function pure() {
  console.log("\n— the IRS's rates —");
  const rates = ["2023-12-31", "2024-01-01", "2024-12-31", "2025-01-01", "2025-12-31", "2026-01-01", "2026-06-30", "2026-07-01", "2026-12-31", "2027-01-01"].map((d) => rateOn(on(d))?.tenthCents ?? null);
  check("67¢ in 2024, 70¢ in 2025, 72.5¢ to June 2026 and 76¢ after; none before or beyond", rates.join() === [null, 670, 670, 700, 700, 725, 725, 760, 760, null].join(), rates.join());
  check("a year says each rate it had", ratesIn(2026).length === 2 && ratesIn(2025).length === 1 && ratesIn(2027).length === 0);
  console.log("\n— a trip —");
  check("miles at the day's rate, to the cent", tripCents({ date: on("2025-03-03"), milesTenths: 1_000 }) === 7_000 && tripCents({ date: on("2026-06-30"), milesTenths: 101 }) === 732 && tripCents({ date: on("2026-07-01"), milesTenths: 101 }) === 768);
  check("no amount on a day with no rate", tripCents({ date: on("2027-01-01"), milesTenths: 100 }) === null);
  check("miles are read to a tenth", parseMiles("12.4") === 124 && parseMiles("1,204") === 12_040 && parseMiles(".5") === 5 && formatMiles(12_045) === "1,204.5");
  check("and nothing else is", ["", "0", "-3", "12.45", "ten", "123456"].every((s) => parseMiles(s) === null));
  check("a comma only groups thousands: a decimal comma is refused, not read as ten times the miles", ["2,5", "12,4", "1,20", "12,045", ",5", "1,2345"].every((s) => parseMiles(s) === null) && parseMiles("1,204.5") === 12_045);
}

const SLUG = "zz-mileage-verify";
const OWNER = "zz-mileage-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:mileage");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { saveTrip, saveTrips, removeTrip, bookMileage, undoBooking, mileageDeduction, mileageYears } = await import("@/lib/mileage");
  const { addTransaction, createManualEntry } = await import("@/lib/manual");
  const { deleteEntry, reverseEntry } = await import("@/lib/journalEdits");
  const { setBooksLock } = await import("@/lib/lock");
  const { profitAndLoss, trialBalance } = await import("@/lib/reports");
  const { exportReport } = await import("@/lib/exports");
  const { nonCash } = await import("@/lib/runway");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Mileage", ownerEmail: OWNER, profile: { entityType: "SOLE_PROP", industry: "TRADES" } });
    const db = workspaceDb(ws.id);
    const now = new Date("2026-08-10T18:00:00Z");
    const trip = (date: string, milesTenths: number, purpose = "Site visit") => ({ date: on(date), purpose, fromPlace: "Workshop", toPlace: "12 Example St", milesTenths });
    const add = async (date: string, miles: number, purpose?: string) => {
      const r = await saveTrip(db, trip(date, miles, purpose), undefined, now);
      if (!r.ok) throw new Error(r.error);
      return r.id;
    };
    const linesOf = async (id: string) =>
      (await db.journalEntry.findUniqueOrThrow({ where: { id }, select: { lines: { orderBy: { debitCents: "desc" }, select: { debitCents: true, creditCents: true, account: { select: { code: true } } } } } })).lines.map((l) => `${l.account.code}${l.debitCents ? "+" : "-"}${l.debitCents || l.creditCents}`).join(" ");

    console.log("\n— database: the log —");
    const june = await add("2026-06-30", 101);
    await add("2026-06-02", 1_000);
    await add("2026-07-01", 101);
    await add("2025-12-31", 500);
    check("a day to come, and one before the rates, are refused", !(await saveTrip(db, trip("2026-08-11", 10), undefined, now)).ok && !(await saveTrip(db, trip("2023-12-31", 10), undefined, now)).ok);
    check("several are added together, or none", !(await saveTrips(db, [trip("2026-08-01", 10), trip("2026-08-12", 10)], undefined, now)).ok && (await db.mileageTrip.count()) === 4);
    check("nor one with no purpose or place", !(await saveTrips(db, [trip("2026-08-01", 10, " ")], undefined, now)).ok && !(await saveTrips(db, [{ ...trip("2026-08-01", 10), toPlace: "" }], undefined, now)).ok);
    const sent = await Promise.all([1, 2].map(() => saveTrips(db, [trip("2024-03-03", 10)], undefined, now, { skipSame: true })));
    check("a call sent twice at once logs its trip once", sent.every((r) => r.ok) && (await db.mileageTrip.deleteMany({ where: { date: on("2024-03-03") } })).count === 1);
    const reference = crypto.randomUUID();
    const tries = await Promise.all([1, 2].map(() => saveTrip(db, trip("2024-04-04", 10), undefined, now, { clientReference: reference })));
    const retried = await saveTrip(db, trip("2024-04-04", 10), undefined, now, { clientReference: reference });
    const another = await saveTrip(db, trip("2024-04-04", 10), undefined, now, { clientReference: crypto.randomUUID() });
    check(
      "a form's save sent again answers with the first trip; the same trip typed afresh is a second",
      [...tries, retried, another].every((r) => r.ok) && new Set([...tries, retried].map((r) => r.ok && r.id)).size === 1 && (await db.mileageTrip.deleteMany({ where: { date: on("2024-04-04") } })).count === 2
    );
    const before = await mileageDeduction(db, 2026);
    check("the year is the calendar year's, each trip at its own day's rate", before.trips.length === 3 && before.cents === 7_250 + 732 + 768 && before.notBookedCents === before.cents && before.kind === "DEDUCTION", JSON.stringify(before));
    check("the years with trips are offered", (await mileageYears(db, on("2026-08-10"))).join() === "2026,2025");

    console.log("\n— database: booking —");
    const twice = await Promise.all([bookMileage(db, 2026), bookMileage(db, 2026)]);
    check("two at once book each trip once, an entry a month", twice.every((r) => r.ok) && twice.reduce((s, r) => s + (r.ok ? r.trips : 0), 0) === 3 && (await db.journalEntry.count()) === 2, JSON.stringify(twice));
    const booked = await mileageDeduction(db, 2026);
    const jun = booked.bookings.find((b) => b.date.getUTCMonth() === 5)!;
    check("a sole proprietor's: the vehicle expense, from what the owner put in", (await linesOf(jun.id)) === "6130+7982 3000-7982" && jun.trips === 2 && jun.date.getTime() === on("2026-06-30").getTime(), await linesOf(jun.id));
    check("it is in the profit and loss, and nothing is left to add", booked.bookedCents === before.cents && booked.notBookedCents === 0 && (await profitAndLoss(db, on("2026-01-01"), on("2026-12-31"))).expense.find((e) => e.code === "6130")?.amountCents === before.cents);
    const year = { key: "year", from: on("2026-01-01"), to: on("2026-12-31") };
    check("put in by the owner, it takes no cash: burn leaves it out", (await nonCash(db, [year])).expense.year === before.cents);
    const edit = await saveTrip(db, trip("2026-06-30", 900), june, now);
    check("a booked trip can't be changed or removed", !edit.ok && /booked/.test(edit.error) && !(await removeTrip(db, june)).ok);
    check("nor its entry deleted or reversed on the Journal, which says where to", (await Promise.all([deleteEntry(db, jun.id), reverseEntry(db, jun.id)])).every((r) => !r.ok && /Mileage page/.test(r.error)));
    await add("2026-06-15", 200);
    const more = await bookMileage(db, 2026);
    check("a trip remembered later is booked by itself", more.ok && more.trips === 1 && more.cents === 1_450 && (await mileageDeduction(db, 2026)).bookings.length === 3);

    console.log("\n— database: undoing, and the closed period —");
    const undone = await undoBooking(db, jun.id);
    const after = await mileageDeduction(db, 2026);
    check("undone, its trips are kept and can be changed", undone.ok && after.notBookedCents === 7_982 && (await saveTrip(db, trip("2026-06-30", 201), june, now)).ok);
    const again = await bookMileage(db, 2026);
    check("…and booked again at their new miles", again.ok && again.trips === 2 && again.cents === 7_250 + 1_457, JSON.stringify(again));
    await setBooksLock(db, on("2026-06-30"));
    await add("2026-06-20", 100);
    await add("2026-07-20", 100);
    const open = await bookMileage(db, 2026);
    const closed = await mileageDeduction(db, 2026);
    check("a trip in the closed period stays off the books, and is still in the year's figure", open.ok && open.trips === 1 && closed.closedCents === 725 && closed.notBookedCents === 725, JSON.stringify([open, closed.closedCents]));
    const locked = await undoBooking(db, closed.bookings.find((b) => b.closed)!.id);
    check("a closed booking can't be undone", !locked.ok && /closed/i.test(locked.error));
    await setBooksLock(db, on("2026-07-10"));
    const july = (await mileageDeduction(db, 2026)).bookings.find((b) => b.date.getTime() === on("2026-07-20").getTime())!;
    await setBooksLock(db, null);
    await undoBooking(db, july.id);
    await add("2026-07-05", 50);
    await bookMileage(db, 2026);
    await setBooksLock(db, on("2026-07-10"));
    const split = (await mileageDeduction(db, 2026)).bookings.find((b) => b.date.getTime() === on("2026-07-20").getTime())!;
    check("nor one with a trip in the closed period, though its entry isn't", split.closed && !july.closed && !(await undoBooking(db, split.id)).ok, JSON.stringify([july, split]));
    await setBooksLock(db, null);
    const alike = await createManualEntry(db, { date: on("2026-03-01"), memo: "x", lines: [{ accountId: (await db.account.findFirstOrThrow({ where: { code: "6130" } })).id, debitCents: 500, creditCents: 0 }, { accountId: (await db.account.findFirstOrThrow({ where: { code: "3000" } })).id, debitCents: 0, creditCents: 500 }] });
    if (!alike.ok) throw new Error(alike.error);
    await db.journalEntry.update({ where: { id: alike.id }, data: { clientReference: "mileage:2026-03" } });
    check("mileage somebody booked by hand is theirs, and is pointed out", !(await undoBooking(db, alike.id)).ok && (await mileageDeduction(db, 2026)).otherVehicleCents === 500);
    await deleteEntry(db, alike.id);
    check("nor any other entry through it", !(await undoBooking(db, "nope")).ok);
    await db.mileageTrip.create({ data: trip("2027-01-05", 100) });
    const next = await bookMileage(db, 2027);
    check("a trip with no rate yet isn't booked, and is counted as such", next.ok && next.trips === 0 && (await mileageDeduction(db, 2027)).withoutRate === 1);

    console.log("\n— database: other costs, the CSV, and other kinds of business —");
    const bank = await db.account.create({ data: { code: "1100", name: "First Example Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const vehicle = await db.account.findFirstOrThrow({ where: { code: "6130" } });
    await addTransaction(db, { direction: "OUT", date: on("2026-05-01"), description: "Example Fuel", amountCents: 4_000, fundsAccountId: bank.id, categoryAccountId: vehicle.id });
    check("fuel filed beside it is pointed out, and the mileage itself isn't", (await mileageDeduction(db, 2026)).otherVehicleCents === 4_000 && (await mileageDeduction(db, 2025)).otherVehicleCents === 0);
    await db.account.update({ where: { id: vehicle.id }, data: { taxLine: null } });
    await addTransaction(db, { direction: "OUT", date: on("2025-11-01"), description: "Example Fuel", amountCents: 3_000, fundsAccountId: bank.id, categoryAccountId: vehicle.id });
    const closing = await createManualEntry(db, { date: on("2025-12-31"), memo: "Closing entry", lines: [{ accountId: (await db.account.findFirstOrThrow({ where: { code: "3900" } })).id, debitCents: 3_000, creditCents: 0 }, { accountId: vehicle.id, debitCents: 0, creditCents: 3_000 }] });
    check("…with no tax line on the account, and after the year is closed to equity", closing.ok && (await mileageDeduction(db, 2026)).otherVehicleCents === 4_000 && (await mileageDeduction(db, 2025)).otherVehicleCents === 3_000, JSON.stringify([closing, (await mileageDeduction(db, 2025)).otherVehicleCents]));
    await add("2026-08-09", 10);
    const csv = (await exportReport(db, SLUG, "mileage", { from: on("2026-01-01"), to: on("2026-12-31") })).csv;
    check("the CSV has when, why, from, to, miles, rate and amount", /2026-06-02,Site visit,Workshop,12 Example St,100\.0,72\.5,72\.50,yes/.test(csv) && /2026-08-09,.*,no/.test(csv) && !/2025-12-31/.test(csv), csv);
    check("the books balance", (await trialBalance(db, on("2026-12-31"))).balanced);

    for (const [entityType, code, kind] of [["S_CORP", "2600", "REIMBURSEMENT"], ["PARTNERSHIP", "3000", "DEDUCTION"], [null, "2600", "REIMBURSEMENT"]] as const) {
      const other = workspaceDb((await createWorkspace({ slug: `${SLUG}-${(entityType ?? "none").toLowerCase().replace("_", "-")}`, name: "Verify Mileage Other", ownerEmail: OWNER, ...(entityType ? { profile: { entityType, industry: "SERVICES" as const } } : {}) })).id);
      await saveTrip(other, trip("2025-03-03", 1_000), undefined, now);
      const r = await bookMileage(other, 2025);
      const m = await mileageDeduction(other, 2025);
      const credited = (await other.journalLine.findFirstOrThrow({ where: { creditCents: { gt: 0 } }, select: { account: { select: { code: true } } } })).account.code;
      check(`${entityType ?? "no type set"}: from ${code}, as a ${kind.toLowerCase()}`, r.ok && r.cents === 7_000 && credited === code && m.kind === kind, JSON.stringify([r, credited, m.kind]));
      check(`  ${kind === "DEDUCTION" ? "and is no part of burn" : "which is money it will pay, so burn counts it"}`, (await nonCash(other, [{ ...year, from: on("2025-01-01") }])).expense.year === (kind === "DEDUCTION" ? m.bookedCents : 0) && m.bookedCents > 0, `${m.bookedCents}`);
      if (entityType === "S_CORP") check("another company sees none of these trips, nor can undo a booking", m.trips.length === 1 && !(await undoBooking(other, closed.bookings[0].id)).ok);
    }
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
