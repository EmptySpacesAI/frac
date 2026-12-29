// The demo company anyone can open at /demo without an account: the made-up
// café's rows, and the company the seed builds from them.
//
//   pnpm run verify:demo
//
// The rows are pure and run in CI's `check`. Building the company needs a
// local database (CI's db-check has one); it is deleted afterwards. That a
// visitor reads it and changes nothing is verify:auth's, against a running app.
import { demoRows, ensureDemoCompany } from "@/lib/demoCompany";
import { checker, local } from "./kit";

const { counts, check } = checker();

const DAY = 86_400_000;
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));

function pure() {
  console.log("\n— the café's rows —");
  const through = utc(2026, 12, 18);
  const rows = demoRows(through);
  check("the same rows every time", JSON.stringify(rows) === JSON.stringify(demoRows(through)));
  check("twelve months and the month they began in, ending on the day asked for", rows[0].date.getTime() === utc(2025, 12, 1).getTime() && rows.every((r) => r.date.getTime() <= through.getTime()) && through.getTime() - rows[rows.length - 1].date.getTime() <= DAY);
  check("in date order, every amount a positive whole number of cents", rows.every((r, i) => Number.isInteger(r.cents) && r.cents > 0 && (i === 0 || rows[i - 1].date.getTime() <= r.date.getTime())));
  let cash = 0;
  let low = Infinity;
  for (const r of rows) {
    cash += r.direction === "IN" ? r.cents : -r.cents;
    low = Math.min(low, cash);
  }
  check("the bank never goes overdrawn", low > 0, `lowest ${low / 100}`);
  let owed = 0;
  let least = Infinity;
  for (const r of rows.filter((x) => x.code === "2500")) {
    owed += r.direction === "IN" ? r.cents : -r.cents;
    least = Math.min(least, owed);
  }
  check("the loan was borrowed before it is paid down, and is never below nothing", least > 0, `lowest ${least / 100}`);
  const sum = (pick: (code: string) => boolean) => rows.filter((r) => pick(r.code)).reduce((t, r) => t + (r.direction === "IN" ? r.cents : -r.cents), 0);
  const income = sum((c) => c.startsWith("4"));
  const spent = -sum((c) => c >= "5" && c < "7");
  check("a café that makes a modest profit, not a fortune or a loss", income > spent && (income - spent) / income < 0.3, `income ${income / 100}, expenses ${spent / 100}`);
  const waiting = rows.filter((r) => r.code === "6900" || r.code === "4990");
  check("a handful of the last week's rows wait for a category", waiting.length === 4 && waiting.every((r) => through.getTime() - r.date.getTime() <= 7 * DAY));
  const short = demoRows(utc(2027, 1, 2));
  check("a later day moves the whole year along with it", short[0].date.getTime() === utc(2026, 1, 1).getTime() && short[short.length - 1].date.getTime() >= utc(2027, 1, 1).getTime());
}

async function withDatabase() {
  // Before anything is read or written: this half builds a public demo company
  // and deletes the placeholder owner's workspaces, in whatever it is pointed at.
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:demo");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { deleteWorkspace } = await import("@/lib/workspaces");
  const { trialBalance } = await import("@/lib/reports");
  const { booksLockedThrough } = await import("@/lib/lock");
  const demos = () => systemDb.workspace.findMany({ where: { isDemo: true }, select: { id: true, slug: true, createdByUserId: true } });
  const mine = async () => {
    const owner = await systemDb.user.findUnique({ where: { email: "demo-owner@frac.invalid" }, select: { id: true } });
    return owner ? systemDb.workspace.findMany({ where: { createdByUserId: owner.id }, select: { id: true } }) : [];
  };
  if ((await demos()).length > 0) {
    // On a laptop someone's own demo is left alone. Where the database half
    // must run (REQUIRE_DB), not running it is a failure, not a pass.
    if (process.env.REQUIRE_DB === "1") check("no demo company is in the way of building one", false, "a demo company already lives in this database");
    else console.log("\n(a demo company already lives in this database: left alone, database checks skipped)");
    await systemDb.$disconnect();
    return;
  }
  const bystander = await systemDb.workspace.create({ data: { name: "Demo", slug: `demo-bystander-${Date.now()}` }, select: { id: true } });
  try {
    console.log("\n— the company the seed builds —");
    // Built as of three weeks ago, so the later days below are still not the
    // future: the books refuse a row dated after today.
    const today = new Date();
    const at = (days: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) + (days - 21) * DAY);
    const iso = (d: Date | null | undefined) => d?.toISOString().slice(0, 10);
    const now = at(0);
    check("none yet: built", (await ensureDemoCompany(now)) === "built");
    const [demo] = await demos();
    const db = workspaceDb(demo.id);
    const rows = demoRows(at(-1));
    check("exactly one company is the demo, and it is not the one merely called Demo", (await demos()).length === 1 && demo.id !== bystander.id);
    check("every row is in its books", (await db.transaction.count()) === rows.length);
    const tb = await trialBalance(db, at(-1));
    check("the books balance", tb.balanced && tb.totalDebit > 0, `${tb.totalDebit} vs ${tb.totalCredit}`);
    const bank = tb.sections.flatMap((x) => x.rows).find((r) => r.code === "1100");
    const expected = rows.reduce((t, r) => t + (r.direction === "IN" ? r.cents : -r.cents), 0);
    check("the bank holds what the rows add up to", bank?.debitBal === expected, `${bank?.debitBal} vs ${expected}`);
    const locked = await booksLockedThrough(db, { view: true });
    check("last year is closed", iso(locked) === `${at(-1).getUTCFullYear() - 1}-12-31`, String(iso(locked)));
    const owner = await systemDb.user.findUnique({ where: { id: demo.createdByUserId ?? "" }, select: { isDisabled: true, email: true, accounts: { select: { id: true } }, sessions: { select: { id: true } } } });
    check("its owner is a placeholder nobody can sign in as", owner?.isDisabled === true && owner.email.endsWith(".invalid") && owner.accounts.length === 0 && owner.sessions.length === 0);

    check("a few days on: left as it is", (await ensureDemoCompany(at(4))) === "fresh" && (await demos())[0].id === demo.id);
    check("a week on: rebuilt, through the new yesterday", (await ensureDemoCompany(at(8))) === "rebuilt");
    const [next] = await demos();
    const last = await workspaceDb(next.id).transaction.findFirst({ orderBy: { date: "desc" }, select: { date: true } });
    // Its last row, not the day itself: a Sunday with no bill due has none of its own.
    check("…as a new company, the old one gone, still exactly one", next.id !== demo.id && (await demos()).length === 1 && (await mine()).length === 1 && iso(last?.date) === iso(demoRows(at(7)).at(-1)?.date));
    check("…and the company merely called Demo was never touched", (await systemDb.workspace.count({ where: { id: bystander.id, isDemo: false } })) === 1);

    // A build that died halfway leaves an unflagged company of the placeholder's.
    await systemDb.workspace.create({ data: { name: "half", slug: `demo-half-${Date.now()}`, createdByUserId: next.createdByUserId } });
    check("a half-built leftover is cleared by the next rebuild", (await ensureDemoCompany(at(20))) === "rebuilt" && (await mine()).length === 1 && (await demos()).length === 1);
    const flag = await systemDb.workspace.update({ where: { id: bystander.id }, data: { isDemo: true } }).then(() => "allowed", () => "refused");
    check("the database refuses a second demo company", flag === "refused");
  } finally {
    for (const w of await mine()) await deleteWorkspace(w.id);
    await deleteWorkspace(bystander.id);
    await systemDb.user.deleteMany({ where: { email: "demo-owner@frac.invalid" } });
    await systemDb.$disconnect();
  }
}

async function main() {
  pure();
  if (local()) await withDatabase();
  else console.log("\n— database: skipped (APP_DATABASE_URL isn't local; the company itself is checked in CI's db-check) —");
  console.log(`\n${counts.pass} passed, ${counts.fail} failed`);
  if (counts.fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
