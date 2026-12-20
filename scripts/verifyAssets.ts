// Equipment and vehicles: straight-line depreciation by the month
// (lib/assetMath.ts), and the register that books it (lib/assets.ts).
//
//   pnpm run verify:assets
//
// The arithmetic is pure and runs in CI's `check`. The rest needs a local
// database (CI's db-check has one). Workspaces are deleted afterwards.
import {
  assetProblem,
  depreciationBy,
  depreciationByYear,
  depreciationPlan,
  disposalAmounts,
  finalMonth,
  lastWholeMonth,
  monthEnd,
  monthNo,
  monthTag,
  type AssetTerms,
} from "@/lib/assetMath";
import { toInputDate } from "@/lib/period";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

const on = (s: string) => new Date(`${s}T00:00:00Z`);
const month = (s: string) => monthNo(on(`${s}-01`));
const terms = (over: Partial<AssetTerms> = {}): AssetTerms => ({
  costCents: 1_000_000,
  salvageCents: 100_000,
  method: "STRAIGHT_LINE",
  lifeMonths: 36,
  inServiceOn: on("2026-01-20"),
  openingDepreciationCents: 0,
  depreciateFrom: null,
  ...over,
});
const show = (p: Map<number, number>) => [...p].map(([no, c]) => `${monthTag(no)}:${c}`).join(" ");

function pure() {
  console.log("\n— straight-line, by the month —");
  const t = terms();
  check("$10,000 less $1,000 over 36 months is $250.00 a month, from the whole month it came into use", depreciationBy(t, month("2026-01")) === 25_000 && depreciationBy(t, month("2025-12")) === 0 && depreciationBy(t, month("2026-12")) === 300_000);
  check("it ends on cost less what it is worth at the end, and stops", depreciationBy(t, month("2028-12")) === 900_000 && depreciationBy(t, month("2035-01")) === 900_000 && finalMonth(t) === month("2028-12"));
  const odd = terms({ costCents: 100_000, salvageCents: 0, lifeMonths: 7 });
  const oddPlan = depreciationPlan(odd, { through: month("2026-12"), closedCents: 0, isClosed: () => false });
  check("a cost that doesn't divide evenly still ends to the cent", oddPlan.size === 7 && [...oddPlan.values()].reduce((s, c) => s + c, 0) === 100_000 && Math.max(...oddPlan.values()) - Math.min(...oddPlan.values()) === 1, show(oddPlan));
  check("land, or anything kept at cost, has none", depreciationPlan(terms({ method: "NONE", lifeMonths: null, salvageCents: 0 }), { through: month("2030-01"), closedCents: 0, isClosed: () => false }).size === 0);
  const under = terms({ openingDepreciationCents: 300_000, depreciateFrom: on("2027-01-01") });
  check("one partly depreciated before goes on with what is left, over the months that are left", depreciationBy(under, month("2027-01")) === 25_000 && depreciationBy(under, month("2028-12")) === 600_000);
  check("a month is whole on its last day, not before", lastWholeMonth(on("2026-02-27")) === month("2026-01") && lastWholeMonth(on("2026-02-28")) === month("2026-02") && toInputDate(monthEnd(month("2028-02"))) === "2028-02-29");
  const years = depreciationByYear(terms({ inServiceOn: on("2026-10-05") }));
  check("by year: a part year first, and the last one what is left", years.map((y) => `${y.year}:${y.depreciationCents}`).join() === "2026:75000,2027:300000,2028:300000,2029:225000" && years[3].bookValueCents === 100_000, JSON.stringify(years));

  console.log("\n— closed months —");
  const closedThrough = (s: string) => (no: number) => no <= month(s);
  check("what closed months already hold isn't booked again", show(depreciationPlan(t, { through: month("2026-04"), closedCents: 50_000, isClosed: closedThrough("2026-02") })) === "2026-03:25000 2026-04:25000");
  check("a month closed without its entry is caught up in the first open one", show(depreciationPlan(t, { through: month("2026-04"), closedCents: 25_000, isClosed: closedThrough("2026-02") })) === "2026-03:50000 2026-04:25000");
  check("too much in closed months comes back as a credit, once", show(depreciationPlan(terms({ lifeMonths: 72 }), { through: month("2026-04"), closedCents: 50_000, isClosed: closedThrough("2026-02") })) === "2026-03:-12500 2026-04:12500");

  console.log("\n— disposal, and what is refused —");
  const gain = disposalAmounts({ costCents: 1_000_000, accumulatedCents: 600_000, proceedsCents: 450_000 });
  const loss = disposalAmounts({ costCents: 1_000_000, accumulatedCents: 600_000, proceedsCents: 0 });
  check("sold for more than is left is a gain, scrapped a loss", gain.gainCents === 50_000 && gain.offAssetCents === 550_000 && loss.gainCents === -400_000);
  check(
    "refused: no cost, worth more at the end, no life, more taken than there is, taken but not from when, a start before its use",
    [terms({ costCents: 0 }), terms({ salvageCents: 1_000_001 }), terms({ lifeMonths: null }), terms({ openingDepreciationCents: 950_000, depreciateFrom: on("2027-01-01") }), terms({ openingDepreciationCents: 1 }), terms({ depreciateFrom: on("2025-12-31") })].every((x) => assetProblem(x) !== null) && assetProblem(t) === null && assetProblem(under) === null
  );
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-assets-verify";
const OWNER = "zz-assets-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:assets");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { saveAsset, removeAsset, bookDepreciation, disposeAsset, undoDisposal, assetStandings, accountsApart } = await import("@/lib/assets");
  const { createManualEntry, addTransaction } = await import("@/lib/manual");
  const { deleteEntry, reverseEntry } = await import("@/lib/journalEdits");
  const { removeAccount } = await import("@/lib/accountEdits");
  const { setBooksLock } = await import("@/lib/lock");
  const { trialBalance, profitAndLoss } = await import("@/lib/reports");
  const { exportReport } = await import("@/lib/exports");
  const { finishSync } = await import("@/lib/syncWorkspace");
  const { closeChecks } = await import("@/lib/close");
  const { runwayScenarios } = await import("@/lib/runway");
  const { overviewFigures } = await import("@/lib/overview");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Assets", ownerEmail: OWNER, profile: { entityType: "S_CORP", industry: "TRADES" } });
    const db = workspaceDb(ws.id);
    const bank = await db.account.create({ data: { code: "1100", name: "First Example Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const byCode = (code: string) => db.account.findFirstOrThrow({ where: { code } });
    // The day these books are read and written on: noon, so the company's zone can't move it.
    const now = new Date("2026-06-10T18:00:00Z");
    const at = (s: string) => new Date(`${s}T18:00:00Z`);
    const entriesOf = async (id: string) =>
      (
        await db.journalEntry.findMany({
          where: { clientReference: { startsWith: `dep:${id}:` } },
          orderBy: { date: "asc" },
          select: { date: true, lines: { select: { debitCents: true, creditCents: true, account: { select: { code: true } } }, orderBy: { debitCents: "desc" } } },
        })
      ).map((e) => `${toInputDate(e.date)} ${e.lines.map((l) => `${l.account.code}${l.debitCents ? "+" : "-"}${l.debitCents || l.creditCents}`).join(" ")}`);
    const balance = async (code: string) => {
      const s = await db.journalLine.aggregate({ where: { account: { code } }, _sum: { debitCents: true, creditCents: true } });
      return Number(s._sum.debitCents ?? 0) - Number(s._sum.creditCents ?? 0);
    };
    const input = { ...terms(), name: "Lathe", kind: "EQUIPMENT" as const, assetAccountId: null, accumulatedAccountId: null, expenseAccountId: null };

    console.log("\n— database: adding one —");
    const lathe = await saveAsset(db, input, undefined, now);
    if (!lathe.ok) throw new Error(lathe.error);
    const made = await entriesOf(lathe.id);
    check("every whole month since it came into use is booked, each on its last day", lathe.booked === 5 && made.length === 5 && made[0] === "2026-01-31 6150+25000 1590-25000" && made[4].startsWith("2026-05-31"), made.join("\n       "));
    check("on the chart's own depreciation account, with an equipment and an accumulated one made for it", (await byCode("1520")).name === "Equipment & Vehicles" && (await byCode("1590")).name === "Accumulated Depreciation" && lathe.assetAccount === "1520 Equipment & Vehicles");
    check("booking again books nothing", (await bookDepreciation(db, now)).booked === 0 && (await entriesOf(lathe.id)).length === 5);
    const twice = await Promise.all([bookDepreciation(db, at("2026-07-31")), bookDepreciation(db, at("2026-07-31"))]);
    check("two at once book each month once", twice.reduce((s, r) => s + r.booked, 0) === 2 && (await entriesOf(lathe.id)).length === 7, JSON.stringify(twice));
    check("the pass after a sync books it too", (await db.journalEntry.deleteMany({ where: { clientReference: { startsWith: `dep:${lathe.id}:2026-07` } } })).count === 1 && (await finishSync(db)).depreciationBooked >= 1);
    const standing = async (id: string, day = "2026-07-31") => (await assetStandings(db, on(day), id))[0];
    await bookDepreciation(db);

    const double = await Promise.all([1, 2].map(() => saveAsset(db, { ...input, name: "Planer", method: "NONE", lifeMonths: null, salvageCents: 0 }, undefined, now)));
    const planer = double.find((r) => r.ok);
    check("the same one added twice at once is added once", double.filter((r) => r.ok).length === 1 && !!planer?.ok && (await removeAsset(db, planer.id)).ok, JSON.stringify(double));

    console.log("\n— database: what it is kept in step with —");
    const entry = await db.journalEntry.findFirstOrThrow({ where: { clientReference: `dep:${lathe.id}:2026-03` } });
    const [del, rev] = [await deleteEntry(db, entry.id), await reverseEntry(db, entry.id)];
    check("its entries can't be deleted or reversed on the Journal, which says where to", !del.ok && /Assets page/.test(del.error) && !rev.ok && /Assets page/.test(rev.error));
    const forged = await createManualEntry(db, { date: on("2026-03-31"), memo: "x", clientReference: `dep:${lathe.id}:2030-01`, lines: [{ accountId: (await byCode("6150")).id, debitCents: 1, creditCents: 0 }, { accountId: (await byCode("1590")).id, debitCents: 0, creditCents: 1 }] });
    check("nor can an entry by hand pass for one", !forged.ok && /reserved/.test(forged.error));
    const kept = await Promise.all(["1520", "1590", "6150"].map(async (c) => removeAccount(db, (await byCode(c)).id)));
    check("nor can its accounts be removed", kept.every((r) => !r.ok && /Lathe/.test(r.error)), JSON.stringify(kept));

    const longer = await saveAsset(db, { ...input, lifeMonths: 72 }, lathe.id, now);
    const rebooked = await entriesOf(lathe.id);
    check("a longer life rebooks the open months, and takes away the ones that aren't due", longer.ok && rebooked.length === 5 && rebooked.every((e) => e.includes("6150+12500")), rebooked.join("\n       "));
    await saveAsset(db, input, lathe.id, now);

    console.log("\n— database: the closed period —");
    await setBooksLock(db, on("2026-03-31"));
    const shorter = await saveAsset(db, { ...input, lifeMonths: 18 }, lathe.id, now);
    const afterClose = await entriesOf(lathe.id);
    check("closed months stay as they are, and the difference lands in the first open one", shorter.ok && afterClose.slice(0, 3).every((e) => e.includes("+25000")) && afterClose[3] === "2026-04-30 6150+125000 1590-125000" && afterClose[4].includes("+50000"), afterClose.join("\n       "));
    const otherExpense = await saveAsset(db, { ...input, expenseAccountId: (await byCode("6120")).id }, lathe.id, now);
    check("its accounts can't change once some of it is closed, nor the asset be removed", !otherExpense.ok && /closed period/.test(otherExpense.error) && !(await removeAsset(db, lathe.id)).ok);
    await saveAsset(db, input, lathe.id, now);
    const late = await saveAsset(db, { ...input, name: "Old press" }, undefined, now);
    check("one whose first month is closed has to say what was taken", !late.ok && /already taken/.test(late.error));
    const press = await saveAsset(db, { ...input, name: "Old press", openingDepreciationCents: 75_000, depreciateFrom: on("2026-04-01") }, undefined, now);
    check("…and then goes on from an open month", press.ok && press.booked === 2 && (await entriesOf(press.id))[0] === "2026-04-30 6150+25000 1590-25000", press.ok ? (await entriesOf(press.id)).join() : press.error);
    if (!press.ok) throw new Error();
    const yard = await saveAsset(db, { ...input, name: "Saw", method: "NONE", lifeMonths: null, salvageCents: 0 }, undefined, now);
    const turnedOn = yard.ok ? await saveAsset(db, { ...input, name: "Saw" }, yard.id, now) : yard;
    check("nor can one kept at cost start depreciating from a closed month", yard.ok && !turnedOn.ok && /already taken/.test(turnedOn.error) && (await removeAsset(db, yard.id)).ok);
    await setBooksLock(db, null);
    await db.journalEntry.deleteMany({ where: { clientReference: { in: [`dep:${lathe.id}:2026-05`, `dep:${press.id}:2026-04`] } } });
    const dueBy = async (s: string) => (await closeChecks(db, on("2026-01-01"), on(s))).find((c) => c.id === "depreciation")?.detail ?? null;
    check("the close checklist says which months aren't booked", (await dueBy("2026-03-31")) === null && /^1 month /.test((await dueBy("2026-04-30")) ?? "") && /^2 months /.test((await dueBy("2026-05-31")) ?? ""));
    await bookDepreciation(db, now);
    check("reopened, nothing is booked again", (await bookDepreciation(db, now)).booked === 0);

    console.log("\n— database: sold, scrapped, and undone —");
    const opening = await createManualEntry(db, { date: on("2026-01-01"), memo: "Old press, as it stood", lines: [{ accountId: (await byCode("1520")).id, debitCents: 1_000_000, creditCents: 0 }, { accountId: (await byCode("1590")).id, debitCents: 0, creditCents: 75_000 }, { accountId: (await byCode("3950")).id, debitCents: 0, creditCents: 925_000 }] });
    const bought = await addTransaction(db, { direction: "OUT", date: on("2026-01-20"), description: "Lathe", amountCents: 1_000_000, fundsAccountId: bank.id, categoryAccountId: (await byCode("1520")).id });
    const apart = async () => accountsApart(db, await assetStandings(db, on("2026-06-10")), on("2026-06-10"));
    check("with its purchase filed there, the account and the register agree", opening.ok && bought.ok && (await apart()).length === 0, JSON.stringify(await apart()));
    const locked = async (f: () => Promise<{ ok: boolean }>) => { await setBooksLock(db, on("2026-05-31")); const r = await f(); await setBooksLock(db, null); return !r.ok; };
    check("not on a closed day, a day before it was in use, or one to come", (await locked(() => disposeAsset(db, lathe.id, { on: on("2026-05-10"), proceedsCents: 0 }, now))) && !(await disposeAsset(db, lathe.id, { on: on("2026-01-19"), proceedsCents: 0 }, now)).ok && !(await disposeAsset(db, lathe.id, { on: on("2026-06-11"), proceedsCents: 0 }, now)).ok);
    const sold = await disposeAsset(db, lathe.id, { on: on("2026-05-10"), proceedsCents: 950_000 }, now);
    check("sold in May: depreciation through April, and the rest is the gain", sold.ok && sold.gainCents === 50_000 && (await entriesOf(lathe.id)).length === 4, JSON.stringify(sold));
    check("its depreciation is off the books, and its account waits for the deposit", (await balance("1590")) === -125_000 && (await balance("1520")) === 1_950_000 && (await balance("4960")) === -50_000, `${await balance("1590")} ${await balance("1520")} ${await balance("4960")}`);
    check("which the page points out", (await apart()).map((c) => c.ledgerCents - c.registerCents).join() === "950000");
    const deposit = await addTransaction(db, { direction: "IN", date: on("2026-05-12"), description: "Lathe sold", amountCents: 950_000, fundsAccountId: bank.id, categoryAccountId: (await byCode("1520")).id });
    check("the deposit filed there clears it", deposit.ok && (await balance("1520")) === 1_000_000 && (await apart()).length === 0);
    check("gone, it takes no more depreciation, can't go twice and can't be edited", (await bookDepreciation(db, at("2026-09-30"))).booked > 0 && (await entriesOf(lathe.id)).length === 4 && !(await disposeAsset(db, lathe.id, { on: on("2026-06-01"), proceedsCents: 0 }, now)).ok && !(await saveAsset(db, input, lathe.id, now)).ok && !(await removeAsset(db, lathe.id)).ok);
    const disposal = await db.journalEntry.findFirstOrThrow({ where: { clientReference: `disposal:${lathe.id}` } });
    check("its disposal is undone on its page, not on the Journal", !(await deleteEntry(db, disposal.id)).ok);
    const undone = await undoDisposal(db, lathe.id, now);
    check("undone, the gain goes and the months since are booked", undone.ok && (await balance("4960")) === 0 && (await entriesOf(lathe.id)).length === 5 && (await standing(lathe.id)).gainCents === null);
    const scrapped = await disposeAsset(db, press.id, { on: on("2026-06-05"), proceedsCents: 0 }, now);
    check("scrapped: what was left is a loss, counting what was taken before these books", scrapped.ok && scrapped.gainCents === -(1_000_000 - 75_000 - 50_000), JSON.stringify(scrapped));

    console.log("\n— database: land, reports, and removal —");
    const land = await saveAsset(db, { ...input, name: "Yard", kind: "LAND", method: "NONE", lifeMonths: null, salvageCents: 0, costCents: 5_000_000 }, undefined, now);
    const sameprice = land.ok ? await disposeAsset(db, land.id, { on: on("2026-06-01"), proceedsCents: 5_000_000 }, now) : land;
    check("land is never depreciated, and sold at cost books nothing of its own", land.ok && land.booked === 0 && sameprice.ok && (await db.journalEntry.count({ where: { clientReference: `disposal:${land.id}` } })) === 0);
    const [tb, pnl] = await Promise.all([trialBalance(db, on("2026-12-31")), profitAndLoss(db, on("2026-01-01"), on("2026-03-31"))]);
    check("the books balance, and the quarter's P&L has its three months", tb.balanced && pnl.expense.find((r) => r.code === "6150")?.amountCents === 75_000, JSON.stringify(pnl.expense));
    const csv = await exportReport(db, SLUG, "assets", { from: on("2000-01-01"), to: on("2026-06-10") });
    check("the CSV has every asset with its cost, date, method and depreciation", csv.csv.split("\r\n").length === 5 && /Lathe,Equipment,2026-01-20,10000\.00/.test(csv.csv), csv.csv);
    const gone = await removeAsset(db, lathe.id);
    check("one added by mistake takes its entries with it", gone.ok && (await entriesOf(lathe.id)).length === 0 && !(await removeAsset(db, lathe.id)).ok);

    console.log("\n— database: long lives, and other charts —");
    const tower = await saveAsset(db, { ...input, name: "Workshop", kind: "BUILDING", inServiceOn: on("2000-01-01"), lifeMonths: 468 }, undefined, now);
    check("twenty-six years of months are booked in one go", tower.ok && tower.booked === 317, JSON.stringify(tower));
    const ancient = await saveAsset(db, { ...input, name: "Barn", inServiceOn: on("1995-06-01"), lifeMonths: 468 }, undefined, now);
    check("but none before the reports begin", !ancient.ok && /already taken/.test(ancient.error));
    const mine = await createManualEntry(db, { date: on("2026-06-01"), memo: "x", lines: [{ accountId: bank.id, debitCents: 1, creditCents: 0 }, { accountId: (await byCode("3950")).id, debitCents: 0, creditCents: 1 }] });
    if (!mine.ok) throw new Error(mine.error);
    await db.journalEntry.update({ where: { id: mine.id }, data: { clientReference: "dep:2026-06-01" } });
    check("an entry whose own reference only starts like one can still be deleted", (await deleteEntry(db, mine.id)).ok);
    const brought = workspaceDb((await createWorkspace({ slug: `${SLUG}-brought`, name: "Verify Assets Brought", ownerEmail: OWNER })).id);
    await brought.account.create({ data: { code: "1520", name: "Accumulated Depreciation - Equipment", type: "ASSET", normalBalance: "DEBIT" } });
    const [one, two] = [await saveAsset(brought, input, undefined, now), await saveAsset(brought, { ...input, name: "Press" }, undefined, now)];
    const theirs = await brought.fixedAsset.findMany({ select: { assetAccount: { select: { code: true } }, accumulatedAccount: { select: { code: true } } } });
    check("a chart with 1520 as its accumulated depreciation: one new account for cost, used again", one.ok && two.ok && theirs.map((x) => `${x.assetAccount.code}/${x.accumulatedAccount?.code}`).join() === "1521/1520,1521/1520", JSON.stringify([one, two, theirs]));

    const spending = workspaceDb((await createWorkspace({ slug: `${SLUG}-burn`, name: "Verify Assets Burn", ownerEmail: OWNER })).id);
    const till = await spending.account.create({ data: { code: "1100", name: "First Example Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const accountOf = async (code: string) => (await spending.account.findFirstOrThrow({ where: { code } })).id;
    await addTransaction(spending, { direction: "IN", date: on("2026-01-01"), description: "Opening", amountCents: 12_000_000, fundsAccountId: till.id, categoryAccountId: await accountOf("3100") });
    for (const month of ["01", "02", "03", "04", "05"]) await addTransaction(spending, { direction: "OUT", date: on(`2026-${month}-10`), description: `Rent ${month}`, amountCents: 1_000_000, fundsAccountId: till.id, categoryAccountId: await accountOf("6900") });
    const burn = async () => JSON.stringify([(await runwayScenarios(spending, on("2026-06-10"))).scenarios, await overviewFigures(spending, on("2026-06-10")).then((o) => [o.lastMonthBurn, o.burnRate, o.runway, o.runwayAverage])]);
    const unchanged = await burn();
    const van = await saveAsset(spending, { ...input, name: "Van", inServiceOn: on("2024-01-01") }, undefined, now);
    check("an old asset's depreciation is no part of burn, and doesn't move where the books begin", van.ok && van.booked > 24 && (await burn()) === unchanged && /"id":"3mo","burnPerMonth":1000000/.test(unchanged), `${unchanged}\n       ${await burn()}`);

    const old = workspaceDb((await createWorkspace({ slug: `${SLUG}-old`, name: "Verify Assets Old", ownerEmail: OWNER })).id);
    const inOld = await saveAsset(old, input, undefined, now);
    const own = await old.account.findFirst({ where: { name: "Depreciation" }, select: { code: true, taxLine: true } });
    check("a company from before business types gets the accounts it needs", inOld.ok && inOld.booked === 5 && own?.taxLine === "depreciation", JSON.stringify({ inOld, own }));
    check("another company sees none of it", (await assetStandings(old, on("2026-06-10"), press.id)).length === 0 && !(await undoDisposal(old, press.id, now)).ok);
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
