/**
 * Verifies recurring entries (docs/bookkeeping.md → "Recurring entries"): the
 * days they fall due, booking each once and no more, what waits for a person
 * or for closed books, what a connected bank or an archived account stops, and
 * that a change touches only what is to come. The first half is pure; the
 * second writes to a throwaway company and runs only against a local database.
 *
 * Run: pnpm run verify:recurring
 */
import { local } from "./kit";
import { canBeMonthEnd, carriedOver, handled, nextAfter, occurrence, outstanding, scheduleLabel, type Frequency, type Progress, type Schedule } from "@/lib/recurrence";
import { toInputDate } from "@/lib/period";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

const on = (s: string) => new Date(`${s}T00:00:00.000Z`);
const days = (ds: Date[]) => ds.map(toInputDate).join(" ");
const every = (frequency: Frequency, firstOn: string, more: Partial<Schedule & Progress> = {}): Schedule & Progress => ({
  frequency,
  firstOn: on(firstOn),
  lastOn: null,
  monthEnd: false,
  handledThrough: null,
  waiting: [],
  ...more,
});
const first = (s: Schedule, n: number) => days(Array.from({ length: n }, (_, i) => occurrence(s, i)));

function pure() {
  console.log("\n— the days —");
  check("a week, and two, across a year's end", first(every("WEEKLY", "2026-12-21"), 3) === "2026-12-21 2026-12-28 2027-01-04" && first(every("BIWEEKLY", "2026-12-21"), 3) === "2026-12-21 2027-01-04 2027-01-18");
  check("the 31st is each month's last day, and the 31st again after February", first(every("MONTHLY", "2026-12-31"), 5) === "2026-12-31 2027-01-31 2027-02-28 2027-03-31 2027-04-30");
  check("the 30th stays the 30th", first(every("MONTHLY", "2026-11-30"), 4) === "2026-11-30 2026-12-30 2027-01-30 2027-02-28");
  check("…unless it is said to be the last day", first(every("MONTHLY", "2026-11-30", { monthEnd: true }), 4) === "2026-11-30 2026-12-31 2027-01-31 2027-02-28");
  check("a quarter, and a leap day each year", first(every("QUARTERLY", "2027-11-30"), 3) === "2027-11-30 2028-02-29 2028-05-30" && first(every("YEARLY", "2028-02-29"), 5) === "2028-02-29 2029-02-28 2030-02-28 2031-02-28 2032-02-29");
  check("the last day is a choice only where it isn't one already", canBeMonthEnd(every("MONTHLY", "2027-02-28")) && !canBeMonthEnd(every("MONTHLY", "2028-02-28")) && !canBeMonthEnd(every("MONTHLY", "2026-12-31")) && !canBeMonthEnd(every("WEEKLY", "2026-11-30")));
  check("said in words", scheduleLabel(every("MONTHLY", "2026-12-31")) === "Every month, on the month's last day" && scheduleLabel(every("WEEKLY", "2026-12-31")) === "Every week" && scheduleLabel(every("QUARTERLY", "2026-12-05")) === "Every three months");

  console.log("\n— what is due —");
  const rent = every("MONTHLY", "2026-01-31");
  check("everything from the first day to today, today among it, and nothing to come", days(outstanding(rent, on("2026-04-30"))) === "2026-01-31 2026-02-28 2026-03-31 2026-04-30" && days(outstanding(rent, on("2026-04-29"))) === "2026-01-31 2026-02-28 2026-03-31");
  check("nothing past its last day, which is one itself", days(outstanding({ ...rent, lastOn: on("2026-02-28") }, on("2026-06-01"))) === "2026-01-31 2026-02-28" && nextAfter({ ...rent, lastOn: on("2026-03-30") }, on("2026-02-28")) === null);
  const march = handled(rent, on("2026-04-15"), on("2026-03-31"));
  check("one booked ahead of two earlier leaves those waiting", days(march.waiting) === "2026-01-31 2026-02-28" && days(outstanding({ ...rent, ...march }, on("2026-04-30"))) === "2026-01-31 2026-02-28 2026-04-30", march);
  const jan = handled({ ...rent, ...march }, on("2026-04-15"), on("2026-01-31"));
  check("…and one of those settled doesn't bring March back", days(outstanding({ ...rent, ...jan }, on("2026-04-30"))) === "2026-02-28 2026-04-30", jan);
  check("what waited from before a new first day is let go", days(outstanding({ ...rent, ...march, firstOn: on("2026-02-28") }, on("2026-04-30"))) === "2026-02-28 2026-04-28");
  const booked = every("MONTHLY", "2026-03-01", { handledThrough: on("2026-12-01") });
  const until = (before: Schedule & Progress, after: Schedule) => toInputDate(carriedOver(before, after)!);
  check("moved to later in a month already booked, it isn't due again that month", until(booked, every("MONTHLY", "2026-03-05")) === "2026-12-05" && until(every("MONTHLY", "2026-11-30", { handledThrough: on("2026-12-30") }), every("MONTHLY", "2026-11-30", { monthEnd: true })) === "2026-12-31");
  check("…nor is anything passed over when it isn't moved, moves earlier, or is as often no more", until(booked, booked) === "2026-12-01" && until(booked, every("MONTHLY", "2027-01-05")) === "2026-12-01" && until(every("MONTHLY", "2026-03-15", { handledThrough: on("2026-11-15") }), booked) === "2026-11-15" && until(booked, every("WEEKLY", "2026-12-03")) === "2026-12-01");
  // Every three months or every year, a month is not the measure: the next
  // was due a quarter, or a year, on from the one booked.
  const quarter = every("QUARTERLY", "2026-01-01", { handledThrough: on("2026-01-01") });
  check(
    "a quarterly one moved a month on isn't due again inside the quarter it is booked for",
    until(quarter, every("QUARTERLY", "2026-02-01")) === "2026-02-01" && days(outstanding({ ...every("QUARTERLY", "2026-02-01"), handledThrough: carriedOver(quarter, every("QUARTERLY", "2026-02-01")) }, on("2026-05-01"))) === "2026-05-01"
  );
  check(
    "…while one moved past that quarter, or a yearly one past its year, is due when it comes",
    until(quarter, every("QUARTERLY", "2026-04-15")) === "2026-01-01" && until(every("YEARLY", "2026-03-01", { handledThrough: on("2026-03-01") }), every("YEARLY", "2026-06-01")) === "2026-06-01" && until(every("YEARLY", "2026-03-01", { handledThrough: on("2026-03-01") }), every("YEARLY", "2027-03-15")) === "2026-03-01"
  );
  const long = outstanding(every("WEEKLY", "2000-01-03"), on("2026-12-21"));
  check("twenty-six years of weeks are counted", long.length === 1_408 && toInputDate(long[long.length - 1]) === "2026-12-21", `${long.length}`);
}

const SLUG = "zz-recurring-verify";
const OWNER = "zz-recurring-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:recurring");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const R = await import("@/lib/recurring");
  const { addTransaction, createManualEntry } = await import("@/lib/manual");
  const { deleteEntry, reverseEntry } = await import("@/lib/journalEdits");
  const { setBooksLock } = await import("@/lib/lock");
  const { trialBalance } = await import("@/lib/reports");
  const { syncAllProviders, finishSync, syncEverything } = await import("@/lib/syncWorkspace");
  const { createAccount, removeAccount, restoreAccount } = await import("@/lib/accountEdits");
  const { updateWorkspaceSettings } = await import("@/lib/settings");
  const { closeChecks } = await import("@/lib/close");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Recurring", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const at = (s: string) => new Date(`${s}T18:00:00Z`);
    const made = await createAccount(db, { code: "1110", name: "Harbor Credit Union", type: "ASSET", bank_account: true });
    if (!made.ok) throw new Error(made.error);
    // The feeds' own accounts, which a company has once it connects one.
    await db.account.createMany({
      skipDuplicates: true,
      data: [
        { code: "1020", name: "Meow Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true },
        { code: "2000", name: "Brex Card", type: "LIABILITY", normalBalance: "CREDIT" },
      ],
    });
    const code = async (c: string) => (await db.account.findFirstOrThrow({ where: { code: c }, select: { id: true } })).id;
    const [bank, rentAccount, card, meow, other, software] = await Promise.all(["1110", "6100", "2000", "1020", "5900", "5000"].map(code));

    type Input = Parameters<typeof R.saveRecurring>[1];
    const rent = (firstOn: string, more: Partial<Input> = {}): Input => ({
      name: "Workshop rent",
      direction: "OUT",
      lines: [
        { accountId: rentAccount, debitCents: 120_000, creditCents: 0 },
        { accountId: bank, debitCents: 0, creditCents: 120_000 },
      ],
      frequency: "MONTHLY",
      firstOn: on(firstOn),
      lastOn: null,
      monthEnd: false,
      auto: true,
      ...more,
    });
    const accrual = (firstOn: string, more: Partial<Input> = {}): Input =>
      rent(firstOn, {
        name: "Month-end software",
        direction: null,
        auto: false,
        lines: [
          { accountId: software, debitCents: 5_000, creditCents: 0, memo: "The month's share" },
          { accountId: other, debitCents: 0, creditCents: 5_000 },
        ],
        ...more,
      });
    const save = async (input: Input, opts: Parameters<typeof R.saveRecurring>[2] = {}, now = "2026-04-10") => {
      const r = await R.saveRecurring(db, input, opts, at(now));
      if (!r.ok) throw new Error(`${input.name}: ${r.error}`);
      return r;
    };
    const refusal = async (input: Input, opts: Parameters<typeof R.saveRecurring>[2] = {}, now = "2026-04-10") => {
      const r = await R.saveRecurring(db, input, opts, at(now));
      return r.ok ? "" : r.error;
    };
    const entriesOf = (id: string) =>
      db.journalEntry.findMany({
        where: { clientReference: { startsWith: `recur:${id}:` } },
        orderBy: { date: "asc" },
        select: { id: true, date: true, memo: true, clientReference: true, transaction: { select: { id: true, source: true, amountCents: true, description: true } }, lines: { select: { debitCents: true, creditCents: true, memo: true, accountId: true } } },
      });
    const standing = async (id: string, today: string) => (await R.recurringStandings(db, on(today), id))[0];

    console.log("\n— database: booking by itself —");
    const r1 = await save(rent("2026-01-31"));
    let booked = await entriesOf(r1.id);
    check("what fell due since the first day is booked when it is saved", r1.booked === 3 && r1.due === 0 && days(booked.map((e) => e.date)) === "2026-01-31 2026-02-28 2026-03-31", r1);
    check("…as a transaction typed in by hand would be", booked.every((e) => e.transaction?.source === "MANUAL" && e.transaction.amountCents === -120_000 && e.transaction.description === "Workshop rent") && booked[1].clientReference === `recur:${r1.id}:2026-02-28`);
    check("another pass books nothing more", (await R.bookRecurring(db, at("2026-04-10"))).booked === 0 && (await R.bookRecurring(db, at("2026-04-29"))).booked === 0);
    const two = await Promise.all([1, 2, 3].map(() => R.bookRecurring(db, at("2026-05-01"))));
    check("three at once book April once", two.reduce((n, r) => n + r.booked, 0) === 1 && (await entriesOf(r1.id)).length === 4, two);
    check("it isn't added a second time by a form sent twice", /is here already/.test(await refusal(rent("2026-01-31"))) && (await db.recurringEntry.count()) === 1);
    const s1 = await standing(r1.id, "2026-05-01");
    check("the list says when it is next", s1.due.length === 0 && s1.next !== null && toInputDate(s1.next) === "2026-05-31" && s1.problem === null && s1.amountCents === 120_000, s1);

    console.log("\n— a deleted one stays deleted —");
    booked = await entriesOf(r1.id);
    const gone = await deleteEntry(db, booked[1].id);
    check("what it booked can be deleted, and reversed, like any other", gone.ok && (await reverseEntry(db, booked[0].id)).ok, gone);
    check("…and neither comes back", (await R.bookRecurring(db, at("2026-05-01"))).booked === 0 && days((await entriesOf(r1.id)).map((e) => e.date)) === "2026-01-31 2026-03-31 2026-04-30");
    const again = await R.bookOne(db, r1.id, on("2026-02-28"), at("2026-05-01"));
    check("…nor can it be booked by name", !again.ok && /booked or skipped already/.test(again.error), again);

    console.log("\n— waiting for a person —");
    const a1 = await save(accrual("2026-02-28", { monthEnd: true }));
    check("one that waits books nothing by itself", a1.booked === 0 && a1.due === 2 && (await R.bookRecurring(db, at("2026-04-10"))).booked === 0);
    const march = await R.bookOne(db, a1.id, on("2026-03-31"), at("2026-04-10"));
    const [entry] = await entriesOf(a1.id);
    check("Book books the day it was due, as a journal entry", march.ok && toInputDate(entry.date) === "2026-03-31" && entry.transaction === null && entry.memo === "Month-end software" && entry.lines.some((l) => l.memo === "The month's share"), march);
    check("the earlier one still waits", days((await standing(a1.id, "2026-04-10")).due.map((d) => d.date)) === "2026-02-28");
    const twice = await Promise.all([1, 2].map(() => R.bookOne(db, a1.id, on("2026-02-28"), at("2026-04-10"))));
    check("pressed twice, it is booked once", twice.filter((r) => r.ok).length === 1 && (await entriesOf(a1.id)).length === 2, twice);
    check("a day to come, or one it never falls on, is refused", !(await R.bookOne(db, a1.id, on("2026-04-30"), at("2026-04-29"))).ok && !(await R.bookOne(db, a1.id, on("2026-04-03"), at("2026-04-10"))).ok);
    const skipped = await R.skipOne(db, a1.id, on("2026-04-30"), at("2026-05-01"));
    check("Skip leaves it out for good", skipped.ok && (await entriesOf(a1.id)).length === 2 && (await standing(a1.id, "2026-05-01")).due.length === 0);

    console.log("\n— closed books —");
    await setBooksLock(db, on("2026-06-30"));
    const overtaken = await R.bookRecurring(db, at("2026-08-01"));
    const s2 = await standing(r1.id, "2026-08-01");
    check("what a close overtook waits, and what is after it is booked", overtaken.booked === 1 && s2.due.map((d) => `${toInputDate(d.date)}${d.closed ? " closed" : ""}`).join() === "2026-05-31 closed,2026-06-30 closed", s2.due);
    const inClosed = await R.bookOne(db, r1.id, on("2026-05-31"), at("2026-08-01"));
    check("Book says the books are closed", !inClosed.ok && /closed through Jun 30, 2026/.test(inClosed.error), inClosed);
    check("one that would start in the closed months is refused", /closed through Jun 30, 2026/.test(await refusal(rent("2026-04-01", { name: "Storage" }), {}, "2026-08-01")));
    check("…a change to one already overtaken isn't", (await save(rent("2026-01-31", { lines: rent("2026-01-31").lines.map((l) => ({ ...l, debitCents: l.debitCents && 130_000, creditCents: l.creditCents && 130_000 })) }), { id: r1.id }, "2026-08-01")).due === 2);
    check("…but a change that makes others due in the closed months is", /closed through Jun 30, 2026/.test(await refusal(accrual("2026-02-28", { frequency: "WEEKLY" }), { id: a1.id }, "2026-08-01")));
    check("nothing was written to the closed months", (await db.journalEntry.count({ where: { date: { gte: on("2026-05-01"), lte: on("2026-06-30") } } })) === 0);
    await setBooksLock(db, null);
    check("reopened, they are booked at the new amount", (await R.bookRecurring(db, at("2026-08-01"))).booked === 2 && (await entriesOf(r1.id)).slice(-3).map((e) => e.transaction?.amountCents).join() === "-130000,-130000,-120000", (await entriesOf(r1.id)).map((e) => [e.date, e.transaction?.amountCents]));

    console.log("\n— a change is to what is to come —");
    const before = JSON.stringify(await entriesOf(r1.id));
    const moved = await save(rent("2026-08-15", { name: "Studio rent", frequency: "QUARTERLY" }), { id: r1.id }, "2026-08-02");
    check("what was booked stays as it was", JSON.stringify(await entriesOf(r1.id)) === before && moved.booked === 0);
    check("…and the next follows the new dates", toInputDate((await standing(r1.id, "2026-08-02")).next!) === "2026-08-15");
    const turned = await save(accrual("2026-02-28", { monthEnd: true, auto: true }), { id: a1.id }, "2026-07-02");
    check("told to book by itself, it books what was waiting", turned.booked === 2 && turned.due === 0, turned);
    const ended = await save(accrual("2026-02-28", { monthEnd: true, auto: true, lastOn: on("2026-07-31") }), { id: a1.id }, "2026-07-02");
    check("with a last day, it ends after it", (await R.bookRecurring(db, at("2026-12-20"))).booked >= 1 && (await standing(ended.id, "2026-12-20")).next === null && days((await entriesOf(a1.id)).slice(-1).map((e) => e.date)) === "2026-07-31");
    check("a last day before the first, or before anything is due, is refused", /ends before it starts/.test(await refusal(rent("2026-08-15", { name: "x", lastOn: on("2026-08-01") }))) && /never fall due/.test(await refusal(accrual("2026-02-28", { monthEnd: true, lastOn: on("2026-06-01") }), { id: a1.id }, "2026-07-02")));
    check("a first day typed wrong doesn't book years of it", /would be due already/.test(await refusal(rent("2016-01-01", { name: "x", frequency: "WEEKLY" }))) && /Check the year/.test(await refusal(rent("1999-01-01", { name: "x" }))) && /Check the year/.test(await refusal(rent("2206-01-01", { name: "x" }))));
    const neglected = await save(accrual("2024-06-03", { name: "Weekly count", frequency: "WEEKLY" }), {}, "2024-06-10");
    const lots = await R.saveRecurring(db, accrual("2024-06-03", { name: "Weekly tally", frequency: "WEEKLY" }), { id: neglected.id }, at("2026-07-02"));
    check("one left waiting for two years can still be changed, but a new one can't start that far back", lots.ok && lots.due > 100 && /would be due already/.test(await refusal(accrual("2024-01-01", { name: "x", frequency: "WEEKLY" }), {}, "2026-07-02")));
    await R.removeRecurring(db, neglected.id);
    check("nor do lines that don't balance, or money through two banks", /Debits must equal/.test(await refusal(rent("2026-05-01", { name: "x", lines: [{ accountId: rentAccount, debitCents: 5, creditCents: 0 }, { accountId: bank, debitCents: 0, creditCents: 6 }] }))) && /one account the money moves through/.test(await refusal(rent("2026-05-01", { name: "x", lines: [{ accountId: rentAccount, debitCents: 5, creditCents: 0 }, { accountId: bank, debitCents: 0, creditCents: 3 }, { accountId: card, debitCents: 0, creditCents: 2 }] }))));

    console.log("\n— a connected bank, an archived account —");
    const onMeow = rent("2026-05-01", { name: "Parking", lines: [{ accountId: rentAccount, debitCents: 900, creditCents: 0 }, { accountId: meow, debitCents: 0, creditCents: 900 }] });
    const parking = await save(onMeow);
    await updateWorkspaceSettings(db, { meowApiKey: "zz-not-a-key" });
    check("a bank connected since stops it, and the page says why", (await R.bookRecurring(db, at("2026-05-02"))).booked === 0 && (await entriesOf(parking.id)).length === 0 && /is connected/.test((await standing(parking.id, "2026-05-02")).problem ?? ""));
    check("…nor can it be booked by hand, or written", /is connected/.test(JSON.stringify(await R.bookOne(db, parking.id, on("2026-05-01"), at("2026-05-02")))) && /is connected/.test(await refusal({ ...onMeow, name: "x" })));
    check("nor a journal entry with that bank on a line", /is connected/.test(await refusal({ ...onMeow, name: "x", direction: null })));
    await updateWorkspaceSettings(db, { meowApiKey: null });
    const onCard = { ...onMeow, name: "Design tool", lines: onMeow.lines.map((l) => (l.accountId === meow ? { ...l, accountId: card } : l)) };
    await updateWorkspaceSettings(db, { brexUserToken: "zz-not-a-token" });
    check("a connected card is the same", /is connected/.test(await refusal(onCard)));
    await updateWorkspaceSettings(db, { brexUserToken: null });
    await updateWorkspaceSettings(db, { simplefinAccessUrl: "https://example.invalid/simplefin", simplefinAccounts: { "x:1": { name: "Checking", bank: "Harbor", currency: "USD", accountId: bank, decided: true } } });
    check("and so is a bank SimpleFIN feeds", /is connected/.test(await refusal(rent("2026-05-01", { name: "x" }))));
    await updateWorkspaceSettings(db, { simplefinAccessUrl: null, simplefinAccounts: {} });
    check("disconnected, it is booked after all, and the others were never held up", (await R.bookRecurring(db, at("2026-05-02"))).booked === 1);

    console.log("\n— a bank that brought it itself —");
    const gym = await save(rent("2026-05-01", { name: "Gym", lines: [{ accountId: rentAccount, debitCents: 4_321, creditCents: 0 }, { accountId: bank, debitCents: 0, creditCents: 4_321 }] }), {}, "2026-05-01");
    await db.transaction.create({ data: { source: "SIMPLEFIN", externalId: "zz-gym", date: on("2026-06-03"), description: "GYM", amountCents: -4_321, rawPayload: "{}", journalEntry: { create: { date: on("2026-06-03"), lines: { create: [{ accountId: rentAccount, debitCents: 4_321 }, { accountId: bank, creditCents: 4_321 }] } } } } });
    const after = await R.bookRecurring(db, at("2026-07-02"), gym.id);
    const gymDue = (await standing(gym.id, "2026-07-02")).due;
    check("a day the bank sent the same amount for isn't booked by itself, and the ones around it are", after.booked === 1 && days((await entriesOf(gym.id)).map((e) => e.date)) === "2026-05-01 2026-07-01" && gymDue.length === 1 && toInputDate(gymDue[0].date) === "2026-06-01" && gymDue[0].inBooks, [after, gymDue]);
    check("…a person can still say it is another", (await R.bookOne(db, gym.id, on("2026-06-01"), at("2026-07-02"))).ok);
    const shifted = await save(rent("2026-05-05", { name: "Gym", lines: [{ accountId: rentAccount, debitCents: 4_321, creditCents: 0 }, { accountId: bank, debitCents: 0, creditCents: 4_321 }] }), { id: gym.id }, "2026-07-06");
    check("moved from the 1st to the 5th, July isn't booked twice", shifted.booked === 0 && shifted.due === 0 && toInputDate((await standing(gym.id, "2026-07-06")).next!) === "2026-08-05", shifted);
    await db.account.update({ where: { id: bank }, data: { isCash: false } });
    check("an account no longer marked as a bank stops it, and the page says why", (await R.bookRecurring(db, at("2026-08-06"), gym.id)).booked === 0 && /isn't marked as a bank/.test((await standing(gym.id, "2026-08-06")).problem ?? ""));
    await db.account.update({ where: { id: bank }, data: { isCash: true } });
    await R.removeRecurring(db, gym.id);

    const held = await removeAccount(db, rentAccount);
    check("an account it books to can't be archived", !held.ok && /Recurring page/.test(held.error), held);
    await db.account.update({ where: { id: meow }, data: { isArchived: true } });
    check("one archived some other way stops it, and is named", (await R.bookRecurring(db, at("2026-06-02"))).booked === 0 && /1020 .*archived/.test((await standing(parking.id, "2026-06-02")).problem ?? ""));
    await restoreAccount(db, meow);

    console.log("\n— made from an entry in the books —");
    const typed = await addTransaction(db, { direction: "OUT", date: on("2026-08-31"), description: "Cleaning", amountCents: 8_000, fundsAccountId: bank, categoryAccountId: other });
    if (!typed.ok) throw new Error(typed.error);
    const typedEntry = (await db.transaction.findUniqueOrThrow({ where: { id: typed.id }, select: { journalEntryId: true } })).journalEntryId!;
    const draft = await R.recurringFrom(db, typedEntry);
    check("it fills the form with what the entry was", draft.ok && draft.draft.name === "Cleaning" && draft.draft.direction === "OUT" && draft.draft.lines.length === 2 && toInputDate(draft.draft.firstOn) === "2026-08-31", draft);
    if (!draft.ok) throw new Error(draft.error);
    const cleaning = await save({ ...draft.draft, frequency: "MONTHLY", lastOn: null, monthEnd: false, auto: true }, { fromEntryId: typedEntry }, "2026-10-05");
    check("…and goes on from it: that day isn't booked again, and the 31st is kept", cleaning.booked === 1 && days((await entriesOf(cleaning.id)).map((e) => e.date)) === "2026-09-30" && toInputDate((await standing(cleaning.id, "2026-10-05")).next!) === "2026-10-31", cleaning);
    const feed = await db.transaction.create({ data: { source: "BREX_CASH", externalId: "zz-1", date: on("2026-08-01"), description: "From the bank", amountCents: -100, rawPayload: "{}", journalEntry: { create: { date: on("2026-08-01"), lines: { create: [{ accountId: other, debitCents: 100 }, { accountId: bank, creditCents: 100 }] } } } }, select: { journalEntryId: true } });
    const own = (await entriesOf(cleaning.id))[0].id;
    check("not from a bank's own row, nor from one a recurring entry booked", !(await R.recurringFrom(db, feed.journalEntryId!)).ok && !(await R.recurringFrom(db, own)).ok && !(await R.recurringFrom(db, "nope")).ok);
    const grid = await createManualEntry(db, { date: on("2026-08-31"), memo: "Grid", lines: [{ accountId: other, debitCents: 100, creditCents: 0 }, { accountId: software, debitCents: 0, creditCents: 100 }] });
    const gridDraft = grid.ok ? await R.recurringFrom(db, grid.id) : null;
    check("a journal entry stays one", !!gridDraft?.ok && gridDraft.draft.direction === null && gridDraft.draft.name === "Grid");

    for (const d of ["2026-09-01", "2026-10-02"]) {
      const t = await addTransaction(db, { direction: "OUT", date: on(d), description: "Storage unit", amountCents: 7_700, fundsAccountId: bank, categoryAccountId: other });
      if (!t.ok) throw new Error(t.error);
    }
    const firstUnit = await db.journalEntry.findFirstOrThrow({ where: { memo: "Storage unit" }, orderBy: { date: "asc" }, select: { id: true } });
    const unit = await R.recurringFrom(db, firstUnit.id);
    if (!unit.ok) throw new Error(unit.error);
    const storage = await save({ ...unit.draft, frequency: "MONTHLY", lastOn: null, monthEnd: false, auto: true }, { fromEntryId: firstUnit.id }, "2026-11-05");
    check("made from an older one, a later one typed in by hand isn't booked again", storage.booked === 1 && storage.due === 1 && days((await entriesOf(storage.id)).map((e) => e.date)) === "2026-11-01" && (await standing(storage.id, "2026-11-05")).due[0].inBooks, storage);
    await R.removeRecurring(db, storage.id);
    const readded = await save({ ...unit.draft, frequency: "MONTHLY", lastOn: null, monthEnd: false, auto: true }, { fromEntryId: firstUnit.id }, "2026-11-05");
    check("…nor is what one like it booked before it was removed", readded.booked === 0 && readded.due === 2, readded);
    await R.removeRecurring(db, readded.id);

    const { saveLoan, splitLoanPayments } = await import("@/lib/loans");
    const vanLoan = await saveLoan(db, { name: "Van loan", amountCents: 2_400_000, rateMilli: 6_000, termMonths: 48, startedOn: on("2026-08-01"), firstPaymentOn: on("2026-09-01"), paymentCents: null, interestMethod: "MONTHLY", openingBalanceCents: null, openingOn: null, autoSplit: true, liabilityAccountId: null, interestAccountId: null });
    if (!vanLoan.ok) throw new Error(vanLoan.error);
    const { liabilityAccountId: owed, interestAccountId: interest } = await db.loan.findFirstOrThrow({ select: { liabilityAccountId: true, interestAccountId: true } });
    const instalment = await addTransaction(db, { direction: "OUT", date: on("2026-09-01"), description: "Van payment", amountCents: 56_364, fundsAccountId: bank, categoryAccountId: owed });
    if (!instalment.ok) throw new Error(instalment.error);
    await splitLoanPayments(db);
    const paidEntry = (await db.transaction.findUniqueOrThrow({ where: { id: instalment.id }, select: { journalEntryId: true } })).journalEntryId!;
    const loanDraft = await R.recurringFrom(db, paidEntry);
    if (!loanDraft.ok) throw new Error(loanDraft.error);
    check("a loan payment already split goes on whole", (await db.journalLine.count({ where: { journalEntryId: paidEntry } })) === 3 && loanDraft.draft.direction === "OUT" && loanDraft.draft.lines.length === 2 && loanDraft.draft.lines.some((l) => l.accountId === owed && l.debitCents === 56_364), loanDraft);
    const vanPayments = await save({ ...loanDraft.draft, frequency: "MONTHLY", lastOn: null, monthEnd: false, auto: true }, { fromEntryId: paidEntry }, "2026-11-05");
    await splitLoanPayments(db);
    const interests = (await db.journalLine.findMany({ where: { accountId: interest, journalEntry: { memo: "Van payment" } }, orderBy: { journalEntry: { date: "asc" } }, select: { debitCents: true } })).map((l) => l.debitCents);
    check("…so each month is split with its own interest", vanPayments.booked === 2 && interests.length === 3 && interests[0] > interests[1] && interests[1] > interests[2], interests);

    console.log("\n— with the sync, and around it —");
    const weekly = await R.saveRecurring(db, rent(toInputDate(new Date(Date.now() - 3 * 86_400_000)), { name: "Window cleaner", frequency: "WEEKLY", auto: false }));
    if (!weekly.ok) throw new Error(weekly.error);
    await db.recurringEntry.update({ where: { id: weekly.id }, data: { auto: true } });
    const pressed = await syncEverything(db);
    check("Sync all with no bank says so, and books nothing behind it", !pressed.ok && /No connections/.test(pressed.error) && (await entriesOf(weekly.id)).length === 0, pressed);
    const sync = await syncAllProviders(db);
    check("the schedule books it with no bank connected", sync.ran.length === 0 && sync.finishError === undefined && (await entriesOf(weekly.id)).length === 1, sync);
    check("the pass after a sync counts what it booked", (await finishSync(db)).recurringBooked === 0);
    const reserved = await createManualEntry(db, { date: on("2026-08-31"), memo: "x", clientReference: `recur:${weekly.id}:2026-08-31`, lines: [{ accountId: other, debitCents: 100, creditCents: 0 }, { accountId: software, debitCents: 0, creditCents: 100 }] });
    check("nobody else can use its references", !reserved.ok && /reserved/.test(reserved.error));
    const late = await R.saveRecurring(db, accrual(toInputDate(new Date(Date.now() - 40 * 86_400_000)), { name: "Unbooked", frequency: "YEARLY" }));
    const checks = await closeChecks(db, on("2026-01-01"), new Date());
    check("the close checklist names what is waiting", late.ok && checks.some((c) => c.id === "recurring" && /^1 recurring entry is due/.test(c.detail)), checks.filter((c) => c.id === "recurring"));
    const kept = (await entriesOf(weekly.id)).length;
    check("taken off the list, what it booked stays", (await R.removeRecurring(db, weekly.id)).ok && (await entriesOf(weekly.id)).length === kept && !(await R.removeRecurring(db, weekly.id)).ok && (await db.recurringLine.count({ where: { recurringId: weekly.id } })) === 0);
    const elsewhere = workspaceDb((await createWorkspace({ slug: `${SLUG}-b`, name: "Verify Recurring B", ownerEmail: OWNER })).id);
    check("another company sees none, and can't book or remove one", (await R.recurringStandings(elsewhere, on("2026-12-01"))).length === 0 && !(await R.removeRecurring(elsewhere, r1.id)).ok && !(await R.bookOne(elsewhere, r1.id, on("2026-08-15"), at("2026-09-01"))).ok);
    const { booksBySchedule } = await import("@/lib/syncWorkspace");
    const { saveAsset } = await import("@/lib/assets");
    const idle = await booksBySchedule(elsewhere);
    const van = await saveAsset(elsewhere, { name: "Van", kind: "VEHICLE", costCents: 24_000_00, salvageCents: 0, inServiceOn: on("2026-01-01"), method: "STRAIGHT_LINE", lifeMonths: 60, openingDepreciationCents: 0, depreciateFrom: null, assetAccountId: null, accumulatedAccountId: null, expenseAccountId: null }, undefined, at("2026-02-15"));
    check("a company with no bank is on the schedule for what is recurring, or for an asset losing value", !idle && van.ok && (await booksBySchedule(elsewhere)) && (await booksBySchedule(db)), { idle, van });
    const ranAlone = await syncAllProviders(elsewhere);
    check("…and its depreciation is booked there", ranAlone.ran.length === 0 && ranAlone.finishError === undefined && (await elsewhere.journalEntry.count({ where: { clientReference: { startsWith: "dep:" } } })) > 1, ranAlone);
    check("the books balance", (await trialBalance(db, on("2027-12-31"))).balanced);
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
