// Verifies that workspaces are isolated by the database, not by app code.
//
//   pnpm run verify:rls
//
// Needs a real Postgres with migrations applied, reached through
// APP_DATABASE_URL as the runtime role (books_app) — docs/development.md → "Local dev". It
// creates two throwaway workspaces, writes to both, and tries every way one
// could reach the other: reads, updates, deletes, cross-workspace foreign keys,
// forged workspaceIds, unscoped queries, and pooled-connection leakage. Then it
// deletes them. Local databases only; it refuses anything else. DATABASE_URL
// (the owner) is used once, to check the RLS guard refuses it.
//
// Run it after touching lib/db.ts, a migration, or anything that adds a model.
import { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { systemDb, workspaceDb, assertRlsInForce, rlsProblems, scopeTo, withinWorkspace, WorkspaceScopeError, type WorkspaceDb } from "@/lib/db";
// deleteWorkspace — the Settings → Delete company path — is also the cleanup.
import { createWorkspace, DEFAULT_ACCOUNTS, deleteWorkspace } from "@/lib/workspaces";
import { createJournalEntry } from "@/lib/journal";
import { rebuildJournalEntries } from "@/lib/rebuild";
import { bookFeedTransaction } from "@/lib/feedBooking";
import { workspaceSettings, updateWorkspaceSettings } from "@/lib/settings";
import { attachDocument, documentFile, removeDocument } from "@/lib/documents";
import { assertLocalDatabase } from "./localOnly";
import { listActivity, recordActivity } from "@/lib/activity";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
async function rejects(name: string, fn: () => Promise<unknown>, match?: RegExp) {
  try {
    await fn();
    check(name, false, "succeeded, should have been refused");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    check(name, !match || match.test(msg), match ? `wrong error: ${msg.slice(0, 160)}` : undefined);
  }
}

// Two layers keep companies apart (lib/db.ts): the code's filter and the
// database's policies. With ROW_LEVEL_SECURITY=off and APP_DATABASE_URL the
// owner's, the policies don't bind and everything here rests on the first
// (scripts/ciDbCheck.sh runs it both ways).
const POLICIES = process.env.ROW_LEVEL_SECURITY !== "off";
/** The runtime role with none of the code's own layer around it. */
const bare = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL });

/** How many rows a query with no company sees: the code refuses it, and the policies show it none. */
async function unscoped(model: string): Promise<number> {
  type Counts = Record<string, { count(): Promise<number> }>;
  const refused = await (systemDb as unknown as Counts)[model].count().then(
    () => false,
    (e) => e instanceof WorkspaceScopeError
  );
  if (!refused) return -1;
  return POLICIES ? (bare as unknown as Counts)[model].count() : 0;
}

const SLUGS = ["rls-test-a", "rls-test-b"];
const OWNER = "rls-test@example.invalid";


async function cleanup() {
  const leftovers = await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } });
  for (const w of leftovers) await deleteWorkspace(w.id);
  await systemDb.user.deleteMany({ where: { email: OWNER } });
}

async function seedWorkspace(db: WorkspaceDb, tag: string, externalId = "rls-test-dup") {
  const [cash, expense] = await Promise.all([
    db.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: db.workspaceId, code: "1010" } } }),
    db.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: db.workspaceId, code: "6900" } } }),
  ]);
  const entry = await createJournalEntry(
    {
      date: new Date("2026-01-15"),
      memo: `${tag} entry`,
      lines: [
        { accountId: expense.id, debitCents: 1000 },
        { accountId: cash.id, creditCents: 1000 },
      ],
    },
    db
  );
  const txn = await db.transaction.create({
    data: {
      // Same externalId in both workspaces: uniqueness is per workspace.
      externalId,
      source: "MANUAL",
      date: new Date("2026-01-15"),
      description: `${tag} txn`,
      amountCents: -1000,
      rawPayload: null,
    },
  });
  await updateWorkspaceSettings(db, { wiseApiToken: `${tag}-token` });
  return { cash, expense, entry, txn };
}

async function policyChecks() {
  await assertRlsInForce().then(
    () => check("assertRlsInForce passes for the runtime role", true),
    (e) => check("assertRlsInForce passes for the runtime role", false, String(e))
  );
  // The guard is only worth having if it fires: connected as the owner — the
  // likeliest misconfiguration, APP_DATABASE_URL copied from DATABASE_URL —
  // every policy is a no-op, and it must say so.
  const owner = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    const { problems } = await rlsProblems(owner);
    check("the guard refuses the table owner", problems.some((p) => /owns/.test(p)), problems.join("; ") || "no problems reported");
    // A ledger table someone forgot to list: found from the catalog (R-M11).
    await owner.$executeRawUnsafe(`CREATE TABLE "RlsTestForgotten" (id TEXT PRIMARY KEY, "workspaceId" TEXT NOT NULL)`);
    try {
      const after = await rlsProblems(systemDb);
      check("a new table with a workspaceId that no list names is a problem (R-M11)", after.problems.some((p) => /RlsTestForgotten/.test(p)), after.problems.join("; ") || "no problems reported");
      // The next release's table, seen by this one: isolated, so not a reason to stop serving.
      await owner.$executeRawUnsafe(`ALTER TABLE "RlsTestForgotten" ENABLE ROW LEVEL SECURITY`);
      check("…still one with RLS on and no policy", (await rlsProblems(systemDb)).problems.length === 1);
      await owner.$executeRawUnsafe(`CREATE POLICY "workspace_isolation" ON "RlsTestForgotten" USING ("workspaceId" = current_workspace_id()) WITH CHECK ("workspaceId" = current_workspace_id())`);
      const policied = await rlsProblems(systemDb);
      check("…and not once it has the workspace policy, though it is still named as unlisted", policied.problems.length === 0 && policied.unlisted.join() === "RlsTestForgotten", JSON.stringify(policied));
      await owner.$executeRawUnsafe(`CREATE POLICY "open_to_all" ON "RlsTestForgotten" USING (true)`);
      check("a second policy that lets everyone in makes it a problem again", (await rlsProblems(systemDb)).problems.length === 1);
    } finally {
      await owner.$executeRawUnsafe(`DROP TABLE "RlsTestForgotten"`);
    }
    // A listed table is held to its policy's text too, not only to RLS being on.
    await owner.$executeRawUnsafe(`CREATE POLICY "open_to_all" ON "TransactionNote" USING (true)`);
    try {
      const open = await rlsProblems(systemDb);
      check("a listed table with a second policy that lets everyone in is a problem", open.problems.some((p) => /TransactionNote/.test(p)), open.problems.join("; ") || "no problems reported");
    } finally {
      await owner.$executeRawUnsafe(`DROP POLICY "open_to_all" ON "TransactionNote"`);
    }
    const clean = await rlsProblems(systemDb);
    check("every table with a workspaceId is in one of lib/db.ts's two lists", clean.problems.length === 0 && clean.unlisted.length === 0, JSON.stringify(clean));
  } finally {
    await owner.$disconnect();
  }
}

async function main() {
  await assertLocalDatabase("verify:rls", ["APP_DATABASE_URL", "DATABASE_URL"]);

  await cleanup();

  console.log("\n— the connection is one RLS applies to —");
  if (POLICIES) await policyChecks();
  else check("with the policies off, the app still serves", await assertRlsInForce().then(() => true, () => false));

  const a = await createWorkspace({ slug: SLUGS[0], name: "RLS test A", ownerEmail: OWNER });
  const b = await createWorkspace({ slug: SLUGS[1], name: "RLS test B", ownerEmail: OWNER });
  const dbA = workspaceDb(a.id);
  const dbB = workspaceDb(b.id);
  const A = await seedWorkspace(dbA, "A");
  const B = await seedWorkspace(dbB, "B");

  console.log("\n— each workspace sees only itself —");
  const accountsA = await dbA.account.findMany();
  check("A sees exactly its default chart", accountsA.length === DEFAULT_ACCOUNTS.length, `${accountsA.length}`);
  check("every account A sees is A's", accountsA.every((x) => x.workspaceId === a.id));
  const txnsA = await dbA.transaction.findMany();
  check("A sees one transaction, its own", txnsA.length === 1 && txnsA[0].id === A.txn.id);
  check("the same externalId exists in both", B.txn.externalId === A.txn.externalId);
  check("A sees only its own entry", (await dbA.journalEntry.count()) === 1);
  check("A sees only its own lines", (await dbA.journalLine.count()) === 2);
  const raw = await dbA.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "JournalLine" WHERE "workspaceId" = current_workspace_id()`;
  check("raw SQL is scoped too", Number(raw[0].n) === 2, String(raw[0].n));
  if (POLICIES) {
    const loose = await dbA.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "JournalLine"`;
    check("…by the policies even where it forgets the filter", Number(loose[0].n) === 2, String(loose[0].n));
  }
  check("A's settings hold A's token", (await workspaceSettings(dbA)).wiseApiToken === "A-token");
  check("B's settings hold B's token", (await workspaceSettings(dbB)).wiseApiToken === "B-token");

  console.log("\n— reaching into the other workspace by id —");
  check("read B's transaction from A → null", (await dbA.transaction.findUnique({ where: { id: B.txn.id } })) === null);
  check("read B's account from A → null", (await dbA.account.findUnique({ where: { id: B.cash.id } })) === null);
  // Not found, as for a row that doesn't exist: any other failure isn't the policy at work.
  await rejects("update B's entry from A", () =>
    dbA.journalEntry.update({ where: { id: B.entry.id }, data: { memo: "hijacked" } }),
    /not found/i
  );
  check(
    "updateMany on B's entry from A touches nothing",
    (await dbA.journalEntry.updateMany({ where: { id: B.entry.id }, data: { memo: "hijacked" } })).count === 0
  );
  check(
    "deleteMany on B's lines from A touches nothing",
    (await dbA.journalLine.deleteMany({ where: { journalEntryId: B.entry.id } })).count === 0
  );
  check("B's entry is untouched", (await dbB.journalEntry.findUnique({ where: { id: B.entry.id } }))?.memo === "B entry");

  console.log("\n— linking to the other workspace's rows —");
  await rejects(
    "an entry in A cannot post to B's account",
    () =>
      createJournalEntry(
        {
          date: new Date(),
          memo: "cross",
          lines: [
            { accountId: B.expense.id, debitCents: 1 },
            { accountId: A.cash.id, creditCents: 1 },
          ],
        },
        dbA
      ),
    /Foreign key constraint|violates foreign key/i
  );
  const lineA = await dbA.journalLine.findFirstOrThrow({ where: { journalEntryId: A.entry.id } });
  await rejects(
    "a line in A cannot be recategorized onto B's account",
    () => dbA.journalLine.update({ where: { id: lineA.id }, data: { accountId: B.expense.id } }),
    /Foreign key constraint|violates foreign key/i
  );
  await rejects(
    "createMany of a line onto B's entry from A",
    () => dbA.journalLine.createMany({ data: [{ journalEntryId: B.entry.id, accountId: A.cash.id, debitCents: 1 }] }),
    /Foreign key constraint|violates foreign key/i
  );

  await rejects(
    "a reversal in A cannot point at B's entry (M34)",
    () => dbA.journalEntry.create({ data: { date: new Date(), memo: "cross reversal", reversesId: B.entry.id } }),
    /Foreign key constraint|violates foreign key/i
  );
  await rejects(
    "a transaction in A cannot point at B's entry (M34)",
    () => dbA.transaction.update({ where: { id: A.txn.id }, data: { journalEntryId: B.entry.id } }),
    /Foreign key constraint|violates foreign key/i
  );
  // The partial SET NULL: deleting the original clears reversesId and nothing else.
  const rev = await dbA.journalEntry.create({
    data: {
      date: new Date(),
      memo: "reversal",
      reversesId: A.entry.id,
      lines: { create: [{ accountId: A.cash.id, debitCents: 1000 }, { accountId: A.expense.id, creditCents: 1000 }] },
    },
  });
  await dbA.journalEntry.delete({ where: { id: A.entry.id } });
  const revAfter = await dbA.journalEntry.findUnique({ where: { id: rev.id } });
  check("deleting a reversed entry clears reversesId and keeps the reversal in its workspace", revAfter !== null && revAfter.reversesId === null && revAfter.workspaceId === a.id);
  await dbA.journalEntry.delete({ where: { id: rev.id } });
  A.entry = await createJournalEntry(
    { date: new Date("2026-01-15"), memo: "A entry", lines: [{ accountId: A.expense.id, debitCents: 1000 }, { accountId: A.cash.id, creditCents: 1000 }] },
    dbA
  );

  console.log("\n— money columns (H12, M10) —");
  const big = await createJournalEntry(
    {
      date: new Date("2026-02-01"),
      memo: "Series A wire",
      lines: [{ accountId: A.cash.id, debitCents: 3_000_000_000_00 }, { accountId: A.expense.id, creditCents: 3_000_000_000_00 }],
    },
    dbA
  );
  const bigLine = await dbA.journalLine.findFirstOrThrow({ where: { journalEntryId: big.id, accountId: A.cash.id } });
  check("a $3B line round-trips as a number", typeof bigLine.debitCents === "number" && bigLine.debitCents === 300_000_000_000);
  await dbA.journalEntry.delete({ where: { id: big.id } });
  await rejects(
    "the database refuses a negative debit",
    () => dbA.$executeRaw`INSERT INTO "JournalLine" ("id", "journalEntryId", "accountId", "debitCents", "creditCents") VALUES ('rls-neg', ${A.entry.id}, ${A.cash.id}, -1, 0)`,
    /check constraint/i
  );
  await rejects(
    "the database refuses a line that is both a debit and a credit",
    () => dbA.$executeRaw`INSERT INTO "JournalLine" ("id", "journalEntryId", "accountId", "debitCents", "creditCents") VALUES ('rls-both', ${A.entry.id}, ${A.cash.id}, 5, 5)`,
    /check constraint/i
  );
  await rejects(
    "the database refuses a native amount without its currency",
    () => dbA.$executeRaw`INSERT INTO "JournalLine" ("id", "journalEntryId", "accountId", "debitCents", "creditCents", "nativeDebitCents") VALUES ('rls-native', ${A.entry.id}, ${A.cash.id}, 5, 0, 5)`,
    /check constraint/i
  );

  console.log("\n— category rules: what A learned stays A's —");
  await dbA.categoryRule.create({ data: { matchKey: "acme", direction: "OUT", accountId: A.expense.id } });
  check("A sees its rule", (await dbA.categoryRule.count()) === 1);
  check("B sees no rule", (await dbB.categoryRule.count()) === 0);
  await dbA.budgetLine.create({ data: { year: 2026, accountId: A.expense.id, monthlyCents: 5000 } });
  check("A sees its budget, B doesn't", (await dbA.budgetLine.count()) === 1 && (await dbB.budgetLine.count()) === 0);
  await dbB.budgetLine.deleteMany({});
  await dbB.budgetLine.updateMany({ data: { monthlyCents: 1 } });
  check("…and B can't change it or take it away", (await dbA.budgetLine.findFirst())?.monthlyCents === 5000);
  await rejects("A can't budget one of B's accounts", () => dbA.budgetLine.create({ data: { year: 2026, accountId: B.expense.id, monthlyCents: 5000 } }), /foreign key/i);
  await rejects("A can't write a budget into B", () => dbA.budgetLine.create({ data: { workspaceId: dbB.workspaceId, year: 2026, accountId: B.expense.id, monthlyCents: 5000 } }), /row-level security|names another workspace/i);
  const person = { kind: "RECIPIENT", payeeKeys: ["ach jane doe"], nameType: "I", firstName: "Jane", lastName: "Doe" };
  await dbA.taxParty.create({ data: person });
  check("A sees its contractor, B doesn't", (await dbA.taxParty.count()) === 1 && (await dbB.taxParty.count()) === 0);
  await dbB.taxParty.updateMany({ data: { lastName: "Roe" } });
  await dbB.taxParty.deleteMany({});
  check("…and B can't change or remove them", (await dbA.taxParty.findFirst())?.lastName === "Doe");
  await rejects("A can't write a contractor into B", () => dbA.taxParty.create({ data: { ...person, workspaceId: dbB.workspaceId } }), /row-level security|names another workspace/i);
  await rejects("the database refuses a taxpayer number in the clear", () => dbA.taxParty.create({ data: { ...person, tinType: "SSN", tinSealed: "123-45-6789", tinLast4: "6789" } }), /check constraint/i);
  await dbA.taxParty.create({ data: { kind: "PAYER", nameType: "B", businessName: "A Inc" } });
  await rejects("a company is one payer, not two", () => dbA.taxParty.create({ data: { kind: "PAYER", nameType: "B", businessName: "A Two" } }), /Unique constraint/i);
  await rejects(
    "a rule in A cannot point at B's account",
    () => dbA.categoryRule.create({ data: { matchKey: "cross", direction: "OUT", accountId: B.expense.id } }),
    /Foreign key constraint|violates foreign key/i
  );

  console.log("\n— loans: A's stay A's, on A's accounts —");
  const [owedA, owedB] = await Promise.all([dbA, dbB].map((db) => db.account.findFirstOrThrow({ where: { code: "2600" } })));
  const day = new Date("2026-01-15");
  const loanData = { name: "Van", amountCents: 1_000_000, rateMilli: 6_000, termMonths: 12, startedOn: day, firstPaymentOn: day };
  const loanA = await dbA.loan.create({ data: { ...loanData, liabilityAccountId: owedA.id, interestAccountId: A.expense.id } });
  const loanB = await dbB.loan.create({ data: { ...loanData, liabilityAccountId: owedB.id, interestAccountId: B.expense.id } });
  await dbA.loanPayment.create({ data: { loanId: loanA.id, transactionId: A.txn.id, entryId: A.entry.id, interestCents: 5, decidedBy: "TERMS" } });
  check("each sees only its own loan, and B none of A's payments", (await dbA.loan.count()) === 1 && (await dbB.loan.findMany()).every((l) => l.id === loanB.id) && (await dbB.loanPayment.count()) === 0);
  check("an unscoped read sees none", (await unscoped("loan")) === 0 && (await unscoped("loanPayment")) === 0);
  check("B can't change or remove A's", (await dbB.loan.updateMany({ where: { id: loanA.id }, data: { name: "x" } })).count === 0 && (await dbB.loan.deleteMany({ where: { id: loanA.id } })).count === 0);
  await rejects("a loan in A can't be owed on B's account", () => dbA.loan.create({ data: { ...loanData, liabilityAccountId: owedB.id, interestAccountId: A.expense.id } }), /foreign key/i);
  await rejects("…nor book its interest to B's", () => dbA.loan.update({ where: { id: loanA.id }, data: { interestAccountId: B.expense.id } }), /foreign key/i);
  await rejects("a payment in A can't be on B's loan", () => dbA.loanPayment.updateMany({ data: { loanId: loanB.id } }), /foreign key/i);
  await rejects("…nor be B's transaction", () => dbA.loanPayment.updateMany({ data: { transactionId: B.txn.id } }), /foreign key/i);
  await rejects("the database refuses a loan of nothing", () => dbA.loan.update({ where: { id: loanA.id }, data: { amountCents: 0 } }), /check constraint/i);
  await rejects("…and a half opening balance", () => dbA.loan.update({ where: { id: loanA.id }, data: { openingOn: day } }), /check constraint/i);
  await rejects("an account a loan is owed on can't be deleted", () => dbA.account.delete({ where: { id: owedA.id } }), /foreign key/i);

  console.log("\n— assets: A's stay A's, on A's accounts —");
  const assetData = { name: "Lathe", kind: "EQUIPMENT", costCents: 1_000, method: "STRAIGHT_LINE", lifeMonths: 12, inServiceOn: day };
  const assetA = await dbA.fixedAsset.create({ data: { ...assetData, assetAccountId: A.cash.id, accumulatedAccountId: A.cash.id, expenseAccountId: A.expense.id } });
  check("B sees none of A's, nor can change it, nor does an unscoped read", (await dbB.fixedAsset.count()) === 0 && (await dbB.fixedAsset.updateMany({ where: { id: assetA.id }, data: { name: "x" } })).count === 0 && (await unscoped("fixedAsset")) === 0);
  for (const key of ["assetAccountId", "accumulatedAccountId", "expenseAccountId"] as const) {
    await rejects(`an asset in A can't have B's account as its ${key}`, () => dbA.fixedAsset.update({ where: { id: assetA.id }, data: { [key]: B.expense.id } }), /foreign key/i);
  }
  await rejects("the database refuses straight-line with no life", () => dbA.fixedAsset.update({ where: { id: assetA.id }, data: { lifeMonths: null } }), /check constraint/i);
  await rejects("…and a disposal without what it fetched", () => dbA.fixedAsset.update({ where: { id: assetA.id }, data: { disposedOn: day } }), /check constraint/i);

  console.log("\n— mileage: A's stay A's, on A's entries —");
  const tripA = await dbA.mileageTrip.create({ data: { date: day, purpose: "x", fromPlace: "a", toPlace: "b", milesTenths: 10 } });
  check("B sees none of A's trips, nor can change one, nor does an unscoped read", (await dbB.mileageTrip.count()) === 0 && (await dbB.mileageTrip.deleteMany({ where: { id: tripA.id } })).count === 0 && (await unscoped("mileageTrip")) === 0);
  await rejects("a trip in A can't be booked in B's entry", () => dbA.mileageTrip.update({ where: { id: tripA.id }, data: { journalEntryId: B.entry.id } }), /foreign key/i);
  await rejects("the database refuses a trip of no miles", () => dbA.mileageTrip.update({ where: { id: tripA.id }, data: { milesTenths: 0 } }), /check constraint/i);

  console.log("\n— recurring entries: A's stay A's, on A's accounts —");
  const recurringData = { name: "Rent", frequency: "MONTHLY", firstOn: day, auto: true };
  const recurringA = await dbA.recurringEntry.create({ data: recurringData });
  const recurringB = await dbB.recurringEntry.create({ data: recurringData });
  const recurringLine = { recurringId: recurringA.id, position: 0, accountId: A.expense.id, debitCents: 100 };
  const rentLineA = await dbA.recurringLine.create({ data: recurringLine });
  check("B sees none of A's, nor can change one, nor does an unscoped read", (await dbB.recurringEntry.updateMany({ where: { id: recurringA.id }, data: { name: "x" } })).count === 0 && (await dbB.recurringLine.count()) === 0 && (await unscoped("recurringEntry")) === 0 && (await unscoped("recurringLine")) === 0);
  await rejects("a line in A can't be on B's account", () => dbA.recurringLine.update({ where: { id: rentLineA.id }, data: { accountId: B.expense.id } }), /foreign key/i);
  await rejects("…nor on B's recurring entry", () => dbA.recurringLine.update({ where: { id: rentLineA.id }, data: { recurringId: recurringB.id } }), /foreign key/i);
  await rejects("the database refuses a line that is both a debit and a credit", () => dbA.recurringLine.update({ where: { id: rentLineA.id }, data: { creditCents: 100 } }), /check constraint/i);
  await rejects("…and one that ends before it starts", () => dbA.recurringEntry.update({ where: { id: recurringA.id }, data: { lastOn: new Date(day.getTime() - 86_400_000) } }), /check constraint/i);

  console.log("\n— home offices: A's stay A's —");
  const homeA = await dbA.homeOffice.create({ data: { year: 2025, basis: "SCHEDULE_C", method: "SIMPLIFIED", officeSqft: 100 } });
  check("B sees none of A's, nor can change it, nor does an unscoped read", (await dbB.homeOffice.count()) === 0 && (await dbB.homeOffice.updateMany({ where: { id: homeA.id }, data: { officeSqft: 1 } })).count === 0 && (await unscoped("homeOffice")) === 0);
  check("and both can have one for the same year", !!(await dbB.homeOffice.create({ data: { year: 2025, basis: "SCHEDULE_C", method: "SIMPLIFIED", officeSqft: 100 } })));
  await rejects("the database refuses an office larger than its home", () => dbA.homeOffice.update({ where: { id: homeA.id }, data: { method: "ACTUAL", homeSqft: 50 } }), /check constraint/i);

  console.log("\n— the activity log: what changed in A stays A's (S87) —");
  await recordActivity(dbA, { userId: null, who: "Alice", via: "web" }, "Categorised", "something in A");
  await recordActivity(dbB, { userId: null, who: "Bob", via: "assistant", client: "Claude" }, "Categorised", "something in B");
  // Counted, not only checked row by row: recordActivity swallows a failed
  // write, and every row of an empty list is anyone's.
  const [logA, logB] = await Promise.all([listActivity(dbA), listActivity(dbB)]);
  check(
    "each sees only its own changes",
    logA.length === 1 && logA[0].who === "Alice" && logB.length === 1 && logB[0].who === "Bob",
    JSON.stringify({ A: logA.map((r) => r.who), B: logB.map((r) => r.who) })
  );
  check("an unscoped read sees none", (await unscoped("activityEvent")) === 0);
  await rejects("the app can't rewrite its own company's log (R-M10)", () =>
    dbA.activityEvent.updateMany({ data: { who: "Mallory" } }), /permission denied/);
  await rejects("…nor delete from it (R-M10)", () => dbA.activityEvent.deleteMany({}), /permission denied/);
  const named = { reference: "order-1", transactionId: "t", accountId: "a", learned: false, siblingsFixed: 0 };
  await dbA.apiCategorization.create({ data: named });
  await dbB.apiCategorization.create({ data: { ...named, transactionId: "theirs" } });
  check(
    "an API reference is one company's: both can use it, and each finds its own",
    (await dbA.apiCategorization.findMany({})).map((r) => r.transactionId).join() === "t" && (await unscoped("apiCategorization")) === 0
  );
  const slip = { filename: "slip.jpg", contentType: "image/jpeg", sizeBytes: 4, sha256: "same", bytes: Buffer.from("slip") };
  const [slipA, slipB] = [await dbA.receipt.create({ data: slip, select: { id: true } }), await dbB.receipt.create({ data: slip, select: { id: true } })];
  check(
    "a waiting receipt is one company's, though another has the same photo",
    (await dbA.receipt.count()) === 1 && (await dbA.receipt.count({ where: { id: slipB.id } })) === 0 && (await unscoped("receipt")) === 0
  );
  check(
    "…and A can't delete or change B's",
    (await dbA.receipt.deleteMany({ where: { id: slipB.id } })).count + (await dbA.receipt.updateMany({ where: { id: slipB.id }, data: { filename: "x" } })).count === 0 && (await dbB.receipt.count()) === 1 && !!slipA.id
  );
  const noteA = await dbA.transactionNote.create({ data: { transactionId: A.txn.id, body: "What was this for?", who: "Alice", via: "web" }, select: { id: true } });
  const noteB = await dbB.transactionNote.create({ data: { transactionId: B.txn.id, body: "Ours", who: "Bob", via: "web" }, select: { id: true } });
  check(
    "a note on a transaction is its company's: each reads its own, and an unscoped read none",
    (await dbA.transactionNote.findMany({ select: { id: true } })).map((n) => n.id).join() === noteA.id && (await dbA.transactionNote.count({ where: { id: noteB.id } })) === 0 && (await unscoped("transactionNote")) === 0
  );
  check(
    "…and A can't delete or change B's",
    (await dbA.transactionNote.deleteMany({ where: { id: noteB.id } })).count + (await dbA.transactionNote.updateMany({ where: { id: noteB.id }, data: { body: "x" } })).count === 0 && (await dbB.transactionNote.count()) === 1
  );
  await rejects("a note in A cannot be on B's transaction", () => dbA.transactionNote.create({ data: { transactionId: B.txn.id, body: "x", who: "Alice", via: "web" } }), /Foreign key constraint|violates foreign key/i);
  await rejects("…nor be written into B", () => dbA.transactionNote.create({ data: { workspaceId: b.id, transactionId: B.txn.id, body: "x", who: "Alice", via: "web" } }), /row-level security|names another workspace/i);
  // A pair a person unmatched as a transfer. Each company has one transaction
  // here, so the pair is that one twice: whose row it is is all that is checked.
  const pairA = await dbA.transferRejection.create({ data: { lowId: A.txn.id, highId: A.txn.id }, select: { id: true } });
  const pairB = await dbB.transferRejection.create({ data: { lowId: B.txn.id, highId: B.txn.id }, select: { id: true } });
  check(
    "a pair unmatched as a transfer is its company's: each reads its own, and an unscoped read none",
    (await dbA.transferRejection.findMany({ select: { id: true } })).map((p) => p.id).join() === pairA.id && (await dbA.transferRejection.count({ where: { id: pairB.id } })) === 0 && (await unscoped("transferRejection")) === 0
  );
  check(
    "…and A can't delete or change B's",
    (await dbA.transferRejection.deleteMany({ where: { id: pairB.id } })).count + (await dbA.transferRejection.updateMany({ where: { id: pairB.id }, data: { createdAt: new Date(0) } })).count === 0 && (await dbB.transferRejection.count()) === 1
  );
  await rejects("a pair in A cannot name B's transaction", () => dbA.transferRejection.create({ data: { lowId: A.txn.id, highId: B.txn.id } }), /Foreign key constraint|violates foreign key/i);
  await rejects("…nor be written into B", () => dbA.transferRejection.create({ data: { workspaceId: b.id, lowId: B.txn.id, highId: B.txn.id } }), /row-level security|names another workspace/i);
  // L64: a bulk change is several rows at one instant; paging between them
  // by time alone skipped the rest.
  const at = new Date(Date.UTC(2026, 0, 5, 12));
  await dbA.activityEvent.createMany({
    data: ["one", "two", "three"].map((detail) => ({ workspaceId: a.id, at, who: "Alice", via: "web", action: "Bulk", detail })),
  });
  const firstPage = await listActivity(dbA, { limit: 2, before: new Date(at.getTime() + 1) });
  const last = firstPage[firstPage.length - 1];
  const secondPage = await listActivity(dbA, { limit: 2, before: last.at, beforeId: last.id });
  const paged = [...firstPage, ...secondPage].filter((r) => r.action === "Bulk").map((r) => r.detail).sort();
  check("paging through changes made in the same instant skips none", paged.join() === "one,three,two", paged.join());

  console.log("\n— AI suggestions and usage: A's stay A's —");
  await dbA.aiSuggestion.create({ data: { matchKey: "acme", direction: "OUT", accountId: A.expense.id, reason: "a supplier", model: "test" } });
  await dbA.aiUsage.create({ data: { day: new Date("2026-01-15"), calls: 1, tokens: 10 } });
  check("A sees its own", (await dbA.aiSuggestion.count()) === 1 && (await dbA.aiUsage.count()) === 1);
  check("B sees neither", (await dbB.aiSuggestion.count()) === 0 && (await dbB.aiUsage.count()) === 0);
  check("the unscoped client sees neither", (await unscoped("aiSuggestion")) === 0 && (await unscoped("aiUsage")) === 0);
  await rejects(
    "a suggestion in A cannot name B's account",
    () => dbA.aiSuggestion.create({ data: { matchKey: "cross", direction: "OUT", accountId: B.expense.id, reason: "", model: "test" } }),
    /Foreign key constraint|violates foreign key/i
  );
  await rejects(
    "A cannot count its use against B",
    () => dbA.aiUsage.create({ data: { workspaceId: b.id, day: new Date("2026-01-15") } }),
    /row-level security|names another workspace/i
  );

  console.log("\n— paperwork: A's receipts stay A's —");
  const pdf = new TextEncoder().encode("%PDF-1.4\n% receipt\n");
  const attached = await attachDocument(dbA, { transactionId: A.txn.id, filename: "receipt.pdf", bytes: pdf, uploadedByUserId: null });
  check("A attaches a receipt to its transaction", attached.ok, attached.ok ? undefined : attached.error);
  const disguised = await attachDocument(dbA, { transactionId: A.txn.id, filename: "inv‮fdp.pdf.hta", bytes: new TextEncoder().encode("%PDF-1.4\n% other\n"), uploadedByUserId: null });
  check("a file is named for what it is, not what it claimed, and shows as typed (R-M9)", disguised.ok && disguised.document.filename === "invfdp.pdf", disguised.ok ? disguised.document.filename : disguised.error);
  if (disguised.ok) await removeDocument(dbA, disguised.document.id);
  const docId = attached.ok ? attached.document.id : "";
  check("A sees the document and its file", (await documentFile(dbA, docId))?.bytes.byteLength === pdf.byteLength);
  check("B sees neither", (await documentFile(dbB, docId)) === null && (await dbB.documentContent.count()) === 0);
  const intoB = await attachDocument(dbA, { transactionId: B.txn.id, filename: "x.pdf", bytes: pdf, uploadedByUserId: null });
  check("A can't attach to B's transaction", !intoB.ok && /not found/i.test(intoB.error));
  await rejects(
    "a document in A cannot point at B's transaction, even written directly",
    () => dbA.document.create({ data: { transactionId: B.txn.id, filename: "x", contentType: "application/pdf", sizeBytes: 1, sha256: "x" } }),
    /Foreign key constraint|violates foreign key/i
  );
  check("B can't remove A's document", !(await removeDocument(dbB, docId)).ok && (await dbA.document.count()) === 1);
  check("an HTML file is refused whatever it's called", !(await attachDocument(dbA, { transactionId: A.txn.id, filename: "r.pdf", bytes: new TextEncoder().encode("<html><script>"), uploadedByUserId: null })).ok);

  console.log("\n— classes, locations and tags: A's lists stay A's —");
  const [labelA, labelB] = await Promise.all([dbA.label.create({ data: { kind: "CLASS", name: "Retail" } }), dbB.label.create({ data: { kind: "CLASS", name: "Retail" } })]);
  await dbA.transactionTag.create({ data: { transactionId: A.txn.id, labelId: labelA.id } });
  check("both companies may have one of the same name, each seeing its own", (await dbA.label.count()) === 1 && (await dbB.label.findMany())[0].id === labelB.id);
  check("B sees no tag of A's", (await dbB.transactionTag.count()) === 0);
  await dbB.transactionTag.create({ data: { transactionId: B.txn.id, labelId: labelB.id } });
  const crossFk = /Foreign key constraint|violates foreign key/i;
  await rejects("a transaction in A cannot take B's class", () => dbA.transaction.updateMany({ where: { id: A.txn.id }, data: { classId: labelB.id } }), crossFk);
  await rejects("…nor B's tag", () => dbA.transactionTag.create({ data: { transactionId: A.txn.id, labelId: labelB.id } }), crossFk);
  await rejects("…nor A tag B's transaction", () => dbA.transactionTag.create({ data: { transactionId: B.txn.id, labelId: labelA.id } }), crossFk);
  await dbA.transaction.update({ where: { id: A.txn.id }, data: { classId: labelA.id } });
  await dbA.label.delete({ where: { id: labelA.id } });
  const unlabelled = await dbA.transaction.findUniqueOrThrow({ where: { id: A.txn.id } });
  check("deleting a label clears the column and leaves the transaction its company's", unlabelled.classId === null && unlabelled.workspaceId === a.id);

  console.log("\n— statements: A's reconciling stays A's —");
  const statement = (db: WorkspaceDb, accountId: string) =>
    db.statementReconciliation.create({ data: { accountId, endDate: new Date("2026-01-31"), openingCents: 0, endingCents: 100 } });
  const [stA, stB] = [await statement(dbA, A.cash.id), await statement(dbB, B.cash.id)];
  const tick = (reconciliationId: string, accountId: string) => ({ data: { reconciliationId, accountId, itemKey: "t:x", date: new Date("2026-01-02"), description: "x", amountCents: 100 } });
  await dbA.statementLine.create(tick(stA.id, A.cash.id));
  await dbB.statementLine.create(tick(stB.id, B.cash.id));
  check("each sees its own statement and tick", (await dbA.statementReconciliation.findMany()).map((r) => r.id).join() === stA.id && (await dbB.statementLine.findMany()).map((l) => l.reconciliationId).join() === stB.id);
  await rejects("a statement in A can't be for B's account", () => dbA.statementReconciliation.update({ where: { id: stA.id }, data: { accountId: B.cash.id } }), crossFk);
  await rejects("…nor a tick in A go on B's statement", () => dbA.statementLine.updateMany({ data: { reconciliationId: stB.id } }), crossFk);

  console.log("\n— invoices: A's customers and what they owe stay A's —");
  const bill = async (db: WorkspaceDb, name: string, accountId: string, transactionId: string) => {
    const c = await db.customer.create({ data: { name } });
    const i = await db.invoice.create({ data: { customerId: c.id, number: "INV-0001", status: "ISSUED", date: new Date("2026-01-15"), dueDate: new Date("2026-02-15"), subtotalCents: 1000, totalCents: 1000 } });
    const l = await db.invoiceLine.create({ data: { invoiceId: i.id, position: 0, description: "x", quantityMilli: 1000, unitPriceCents: 1000, amountCents: 1000, accountId } });
    const p = await db.invoicePayment.create({ data: { invoiceId: i.id, transactionId, amountCents: 1000 } });
    await db.invoiceSettings.create({ data: {} });
    return { c, i, l, p };
  };
  const billA = await bill(dbA, "Customer of A", A.expense.id, A.txn.id);
  const billB = await bill(dbB, "Customer of B", B.expense.id, B.txn.id);
  check("the same number exists in both, and each sees its own", (await dbA.invoice.findMany()).map((i) => i.id).join() === billA.i.id && (await dbB.invoice.findMany()).map((i) => i.id).join() === billB.i.id);
  check(
    "B's customer, lines, payments and settings don't exist from A",
    (await dbA.customer.count({ where: { id: billB.c.id } })) + (await dbA.invoiceLine.count({ where: { id: billB.l.id } })) + (await dbA.invoicePayment.count({ where: { id: billB.p.id } })) === 0 &&
      (await dbA.invoiceSettings.count()) === 1
  );
  const fk = /Foreign key constraint|violates foreign key/i;
  await rejects("an invoice in A can't be for B's customer", () => dbA.invoice.update({ where: { id: billA.i.id }, data: { customerId: billB.c.id } }), fk);
  await rejects("…nor owe its tax from B's account", () => dbA.invoice.update({ where: { id: billA.i.id }, data: { taxAccountId: B.expense.id } }), fk);
  await rejects("…nor have a line on B's account", () => dbA.invoiceLine.update({ where: { id: billA.l.id }, data: { accountId: B.expense.id } }), fk);
  await rejects("…nor put a line on B's invoice", () => dbA.invoiceLine.update({ where: { id: billA.l.id }, data: { invoiceId: billB.i.id } }), fk);
  await rejects("…nor be paid by B's transaction", () => dbA.invoicePayment.update({ where: { id: billA.p.id }, data: { transactionId: B.txn.id } }), fk);
  await rejects("…nor pay B's invoice", () => dbA.invoicePayment.update({ where: { id: billA.p.id }, data: { invoiceId: billB.i.id } }), fk);

  console.log("\n— bills: what A owes stays A's —");
  const owe = async (db: WorkspaceDb, accountId: string, transactionId: string) => {
    const b = await db.bill.create({ data: { vendorName: "A vendor", date: new Date("2026-01-15"), dueDate: new Date("2026-02-15"), totalCents: 1000 } });
    const l = await db.billLine.create({ data: { billId: b.id, position: 0, amountCents: 1000, accountId } });
    const p = await db.billPayment.create({ data: { billId: b.id, transactionId, amountCents: 1000 } });
    await db.billFile.create({ data: { billId: b.id, filename: "bill.pdf", contentType: "application/pdf", sizeBytes: 4, bytes: Buffer.from("file") } });
    return { b, l, p };
  };
  const oweA = await owe(dbA, A.expense.id, A.txn.id);
  const oweB = await owe(dbB, B.expense.id, B.txn.id);
  check(
    "B's bill, its lines, payments and file don't exist from A",
    (await dbA.bill.count()) === 1 && (await dbA.billFile.count()) === 1 &&
      (await dbA.bill.count({ where: { id: oweB.b.id } })) + (await dbA.billLine.count({ where: { id: oweB.l.id } })) + (await dbA.billPayment.count({ where: { id: oweB.p.id } })) +
        (await dbA.billFile.count({ where: { billId: oweB.b.id } })) === 0
  );
  await rejects("a bill in A can't have a line on B's account", () => dbA.billLine.update({ where: { id: oweA.l.id }, data: { accountId: B.expense.id } }), fk);
  await rejects("…nor put a line on B's bill", () => dbA.billLine.update({ where: { id: oweA.l.id }, data: { billId: oweB.b.id } }), fk);
  await rejects("…nor be paid by B's transaction", () => dbA.billPayment.update({ where: { id: oweA.p.id }, data: { transactionId: B.txn.id } }), fk);
  await rejects("…nor pay B's bill", () => dbA.billPayment.update({ where: { id: oweA.p.id }, data: { billId: oweB.b.id } }), fk);
  await rejects("…nor put its file on B's bill", () => dbA.billFile.update({ where: { billId: oweA.b.id }, data: { billId: oweB.b.id } }), /Foreign key|violates|Unique constraint/i);

  console.log("\n— inventory: A's stock stays A's —");
  const stock = async (db: WorkspaceDb, accountId: string, entryId: string) => {
    const i = await db.item.create({ data: { name: "Candle", sku: "C-1", inventoryAccountId: accountId, cogsAccountId: accountId } });
    const m = await db.stockMovement.create({ data: { itemId: i.id, date: new Date("2026-01-15"), kind: "PURCHASE", quantityMilli: 1000, costCents: 500, journalEntryId: entryId } });
    return { i, m };
  };
  const stockA = await stock(dbA, A.expense.id, A.entry.id);
  const stockB = await stock(dbB, B.expense.id, B.entry.id);
  check(
    "B's item and its movements don't exist from A, and each has its own SKU C-1",
    (await dbA.item.count()) === 1 && (await dbA.stockMovement.count()) === 1 && (await dbA.item.count({ where: { id: stockB.i.id } })) + (await dbA.stockMovement.count({ where: { id: stockB.m.id } })) === 0
  );
  await rejects("an item in A can't cost to B's account", () => dbA.item.update({ where: { id: stockA.i.id }, data: { cogsAccountId: B.expense.id } }), fk);
  await rejects("…nor move B's stock", () => dbA.stockMovement.update({ where: { id: stockA.m.id }, data: { itemId: stockB.i.id } }), fk);
  await rejects("…nor be booked by B's entry", () => dbA.stockMovement.update({ where: { id: stockA.m.id }, data: { journalEntryId: B.entry.id } }), fk);
  await rejects("…nor come in on B's bill", () => dbA.stockMovement.update({ where: { id: stockA.m.id }, data: { billId: oweB.b.id } }), fk);
  await rejects("…nor undo B's movement", () => dbA.stockMovement.update({ where: { id: stockA.m.id }, data: { reversesId: stockB.m.id } }), fk);
  await rejects("a bill's line in A can't be for B's item", () => dbA.billLine.update({ where: { id: oweA.l.id }, data: { itemId: stockB.i.id, quantityMilli: 1000 } }), fk);
  await dbA.stockMovement.deleteMany({});
  await dbB.stockMovement.deleteMany({});

  console.log("\n— forging or omitting the workspace —");
  await rejects(
    "A cannot insert a row stamped with B's workspaceId",
    () => dbA.account.create({ data: { workspaceId: b.id, code: "9999", name: "forged", type: "ASSET", normalBalance: "DEBIT" } }),
    /row-level security|names another workspace/i
  );
  await rejects(
    "the unscoped client cannot insert a ledger row that names no company",
    () => systemDb.account.create({ data: { code: "9998", name: "unscoped", type: "ASSET", normalBalance: "DEBIT" } }),
    /names no workspace/i
  );
  if (POLICIES) {
    const row = { code: "9998", name: "unscoped", type: "ASSET", normalBalance: "DEBIT" } as const;
    await rejects("…and the policies refuse one that does", () => systemDb.account.create({ data: { ...row, workspaceId: a.id } }), /row-level security/i);
    await rejects(
      "…and one for B written in A's scope, with the code's layer out of the way",
      () => bare.$transaction(async (tx) => {
        await scopeTo(tx, a.id);
        await tx.account.create({ data: { ...row, workspaceId: b.id } });
      }),
      /row-level security/i
    );
  }
  await rejects("A cannot move a row of its own into B", () => dbA.account.update({ where: { id: A.cash.id }, data: { workspaceId: b.id } }), /row-level security|names another workspace/i);
  check("naming B in a where finds nothing", (await dbA.account.findMany({ where: { workspaceId: b.id } })).length === 0 && (await dbA.account.count({ where: { OR: [{ workspaceId: b.id }, { id: B.cash.id }] } })) === 0);

  console.log("\n— linking by relation, and reaching in from a global table —");
  const mine = { where: { id: A.txn.id } };
  await rejects("A can't take B's row by connecting it", () => dbA.transaction.update({ ...mine, data: { journalEntry: { connect: { id: B.entry.id } } } }), /by "connect"/);
  await rejects("…nor by a list's connect", () => dbA.transaction.update({ ...mine, data: { notes: { connect: { id: "x" } } } }), /by "connect"/);
  await rejects("…nor one nested in a create", () => dbA.journalEntry.create({ data: { date: new Date(), memo: "x", lines: { create: { debitCents: 1, account: { connect: { id: B.cash.id } } } } } }), /by "connect"/);
  await rejects("A can't hand a row to B by relation", () => dbA.account.update({ where: { id: A.cash.id }, data: { workspace: { connect: { id: b.id } } } }), /sets its workspace/);
  await rejects("a global table's include doesn't reach the books", () => systemDb.workspace.findMany({ include: { transactions: true } }), /reaches into/);
  await rejects("…nor its count", () => systemDb.workspace.findMany({ select: { _count: { select: { accounts: true } } } }), /reaches into/);
  await rejects("…nor one two tables away", () => systemDb.membership.findMany({ select: { workspace: { select: { settings: true } } } }), /reaches into/);

  console.log("\n— two first saves at once —");
  await dbA.invoiceSettings.deleteMany({});
  const saves = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) => dbA.invoiceSettings.upsert({ where: { workspaceId: a.id }, update: { nextNumber: i + 1 }, create: { workspaceId: a.id, nextNumber: i + 1 } }))
  );
  check("none trips over another", saves.every((r) => r.status === "fulfilled"), `${saves.filter((r) => r.status === "rejected").length} of 12 failed`);

  console.log("\n— the code's own layer, on every table and every operation —");
  const ledger = Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === "workspaceId" && f.default !== undefined));
  check("every table with a company's rows is one of them", ledger.length >= 39, String(ledger.length));
  const reads = ["findMany", "findFirst", "findFirstOrThrow", "findUnique", "findUniqueOrThrow", "count", "aggregate", "groupBy"];
  const writes = ["update", "updateMany", "updateManyAndReturn", "delete", "deleteMany", "upsert"];
  const loose: string[] = [];
  for (const { name } of ledger) {
    for (const op of [...reads, ...writes]) {
      if (name === "ActivityEvent" && writes.includes(op)) continue;
      const where = withinWorkspace(name, op, { where: { id: "x", AND: { id: "y" } }, data: {} }, "A").where as { AND?: Array<{ workspaceId?: string }> };
      if (!where.AND?.some((c) => c.workspaceId === "A")) loose.push(`${name}.${op}`);
    }
    for (const op of ["create", "createMany", "createManyAndReturn"]) {
      const rows = withinWorkspace(name, op, { data: [{}, {}] }, "A").data as Array<{ workspaceId?: string }>;
      if (!rows.every((r) => r.workspaceId === "A")) loose.push(`${name}.${op}`);
    }
  }
  check("each one is held to the company that asked", loose.length === 0, loose.join(", "));
  const [acc, lines, txns, settings, rules, budgets, parties, docs, files, labels, tags, statements, ticks] = await Promise.all([
    unscoped("account"),
    unscoped("journalLine"),
    unscoped("transaction"),
    unscoped("workspaceSettings"),
    unscoped("categoryRule"),
    unscoped("budgetLine"),
    unscoped("taxParty"),
    unscoped("document"),
    unscoped("documentContent"),
    unscoped("label"),
    unscoped("transactionTag"),
    unscoped("statementReconciliation"),
    unscoped("statementLine"),
  ]);
  const billing =
    (await unscoped("customer")) + (await unscoped("invoice")) + (await unscoped("invoiceLine")) +
    (await unscoped("invoicePayment")) + (await unscoped("invoiceSettings")) + (await unscoped("bill")) +
    (await unscoped("billLine")) + (await unscoped("billPayment")) + (await unscoped("billFile")) + (await unscoped("item")) + (await unscoped("stockMovement"));
  check("nor any customer, invoice, bill or item, nor anything on one", billing === 0, String(billing));
  check(
    "the unscoped client sees no ledger rows at all",
    acc + lines + txns + settings + rules + budgets + parties + docs + files + labels + tags + statements + ticks === 0,
    `${acc}/${lines}/${txns}/${settings}/${rules}/${budgets}/${parties}/${docs}/${files}/${labels}/${tags}/${statements}/${ticks}`
  );

  console.log("\n— interactive transactions —");
  const inTx = await dbA.$tx(async (tx) => ({
    accounts: await tx.account.count(),
    foreign: await tx.transaction.findUnique({ where: { id: B.txn.id } }),
  }));
  check("$tx is scoped to A", inTx.accounts === DEFAULT_ACCOUNTS.length && inTx.foreign === null);

  console.log("\n— pooled connections never carry a scope over —");
  // Interleave scoped work for both workspaces with unscoped reads, far more
  // than the pool has connections, so every connection serves all three.
  const results = await Promise.all(
    Array.from({ length: 60 }, (_, i) =>
      i % 3 === 0
        ? dbA.transaction.findMany().then((r) => r.every((t) => t.workspaceId === a.id) && r.length === 1)
        : i % 3 === 1
          ? dbB.transaction.findMany().then((r) => r.every((t) => t.workspaceId === b.id) && r.length === 1)
          : unscoped("transaction").then((n) => n === 0)
    )
  );
  check("60 interleaved queries each saw only their own scope", results.every(Boolean), `${results.filter((x) => !x).length} leaked`);

  console.log("\n— a rebuild's deletes stay in its workspace —");
  // A feed row with a payload, so the rebuild has an entry to delete and book
  // again: on a workspace with none it does nothing at all.
  const feedRow = await bookFeedTransaction(dbA, {
    externalId: "rls-test-feed",
    source: "CSV",
    date: new Date("2026-01-20"),
    description: "Zzyzx Supplies",
    amountCents: -500,
    rawPayload: { accountId: A.cash.id, description: "Zzyzx Supplies", amountCents: -500 },
    lines: [{ accountId: A.expense.id, debitCents: 500 }, { accountId: A.cash.id, creditCents: 500 }],
  });
  const bookedAs = (await dbA.transaction.findUniqueOrThrow({ where: { id: feedRow } })).journalEntryId;
  const rebuilt = await rebuildJournalEntries(dbA);
  const rebookedAs = (await dbA.transaction.findUniqueOrThrow({ where: { id: feedRow } })).journalEntryId;
  check(
    "rebuilding A deletes its feed entry and books it again",
    rebuilt.rebuilt === 1 && rebuilt.errors.length === 0 && !!rebookedAs && rebookedAs !== bookedAs,
    JSON.stringify(rebuilt)
  );
  check("rebuilding A leaves B's entry", (await dbB.journalEntry.count()) === 1);
  check("rebuilding A leaves B's lines", (await dbB.journalLine.count()) === 2);

  console.log("\n— deleting a workspace takes only its own rows —");
  await rejects(
    "a workspace with journal lines cannot be deleted in one statement",
    () => systemDb.workspace.delete({ where: { id: b.id } }),
    /Foreign key constraint/i
  );
  await seedWorkspace(dbA, "A again", "rls-test-again");
  check("A has journal lines to delete", (await dbA.journalLine.count()) > 0);
  await deleteWorkspace(a.id);
  check("B's accounts survive A's deletion", (await dbB.account.count()) === DEFAULT_ACCOUNTS.length);
  check("B's transaction survives", (await dbB.transaction.count()) === 1);
  check("B's lines survive", (await dbB.journalLine.count()) === 2);
  check("A's rows are gone", (await dbA.account.count()) + (await dbA.transaction.count()) === 0);
  check(
    "…its entries, lines, settings and invitations too",
    (await dbA.journalEntry.count()) + (await dbA.journalLine.count()) + (await dbA.workspaceSettings.count()) === 0 &&
      (await systemDb.invitation.count({ where: { workspaceId: a.id } })) === 0 &&
      (await systemDb.workspace.count({ where: { id: a.id } })) === 0
  );
  check("…and its activity log, which the app itself can't delete from (R-M10)", (await dbA.activityEvent.count()) === 0);
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await systemDb.$disconnect();
    await bare.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  });
