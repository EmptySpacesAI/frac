import { z } from "zod";
import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { isCashAccount, isReservedCode } from "@/lib/accounts";
import {
  assetProblem,
  depreciationBy,
  depreciationByYear,
  depreciationPlan,
  disposalAmounts,
  finalMonth,
  firstMonth,
  lastWholeMonth,
  monthEnd,
  monthNo,
  monthTag,
  type AssetTerms,
  type AssetYear,
  type DepreciationMethod,
} from "@/lib/assetMath";
import { accountBalances } from "@/lib/balances";
import { companyToday } from "@/lib/companyClock";
import { createJournalEntry, type JournalLineInput } from "@/lib/journal";
import { booksLockedThrough, isLocked, lockedMessage, oneAtATime } from "@/lib/lock";
import { formatUSD } from "@/lib/money";
import { ownAccount, type Wanted } from "@/lib/ownAccount";
import { DEPRECIATION_PREFIX, DISPOSAL_PREFIX } from "@/lib/ownEntries";
import { endOfDay, FAR_PAST, formatDate, formatMonthYear, startOfDay } from "@/lib/period";
import { fail, Refused, type Result } from "@/lib/result";

// Equipment, vehicles and what else lasts years: the register, its monthly
// depreciation, and what happens when a thing is sold or scrapped.
// docs/loans-and-deductions.md → "Equipment and vehicles".
//
// The purchase itself is a bank transaction filed to the asset's account. The
// register says what was bought and how long it lasts, and the depreciation
// entries follow from that: what each open month should hold is worked out
// (lib/assetMath.ts) and the entries are made to match, so booking them again
// changes nothing, and an edit moves them all.

const EQUIPMENT: Wanted = {
  code: "1520",
  last: "1589",
  name: "Equipment & Vehicles",
  type: "ASSET",
  description: "What equipment, vehicles and furniture cost. File the purchase here, not to an expense.",
  // Not "Accumulated Depreciation - Equipment", which is the other side of it.
  like: /^(?!.*(accumulated|depreciation)).*(equipment|vehicle|fixed asset|machinery|furniture)/i,
};
const ACCUMULATED: Wanted = {
  code: "1590",
  last: "1599",
  name: "Accumulated Depreciation",
  type: "ASSET",
  description: "Depreciation taken so far on what the company owns. It is negative: cost less this is what is left.",
  like: /accumulated depreciation/i,
  named: "accumulated depreciation",
};
const DEPRECIATION: Wanted = {
  code: "6150",
  last: "6159",
  name: "Depreciation",
  type: "EXPENSE",
  taxLine: "depreciation",
  description: "The year's share of what equipment and vehicles cost.",
  like: /depreciation/i,
};
const DISPOSAL_GAIN: Wanted = {
  code: "4960",
  last: "4969",
  name: "Gain / (Loss) on Assets Sold",
  type: "INCOME",
  description: "What equipment and vehicles sold for, over or under what was left of their cost. Reported on Form 4797, not as sales.",
  like: /gain|loss/i,
};

export const ASSET_KINDS = {
  EQUIPMENT: "Equipment",
  VEHICLE: "Vehicle",
  COMPUTER: "Computers",
  FURNITURE: "Furniture",
  BUILDING: "Building or improvement",
  LAND: "Land",
  OTHER: "Other",
} as const;
export type AssetKind = keyof typeof ASSET_KINDS;

const Cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const AssetInput = z.object({
  name: z.string().trim().min(1, "Give it a name.").max(80),
  kind: z.enum(Object.keys(ASSET_KINDS) as [AssetKind, ...AssetKind[]]),
  costCents: Cents,
  salvageCents: Cents,
  method: z.enum(["STRAIGHT_LINE", "NONE"]),
  lifeMonths: z.number().int().min(1).max(1_200).nullable(),
  inServiceOn: z.date(),
  openingDepreciationCents: Cents,
  depreciateFrom: z.date().nullable(),
  /** Null is the company's own account for it, added if it has none. */
  assetAccountId: z.string().min(1).nullable(),
  accumulatedAccountId: z.string().min(1).nullable(),
  expenseAccountId: z.string().min(1).nullable(),
});
export type AssetInput = z.infer<typeof AssetInput>;

const ACCOUNT = { select: { id: true, code: true, name: true } };
const ASSET_SELECT = {
  id: true,
  name: true,
  kind: true,
  costCents: true,
  salvageCents: true,
  method: true,
  lifeMonths: true,
  inServiceOn: true,
  openingDepreciationCents: true,
  depreciateFrom: true,
  disposedOn: true,
  proceedsCents: true,
  assetAccountId: true,
  accumulatedAccountId: true,
  expenseAccountId: true,
  assetAccount: ACCOUNT,
  accumulatedAccount: ACCOUNT,
  expenseAccount: ACCOUNT,
} satisfies Prisma.FixedAssetSelect;

type AccountRef = { id: string; code: string; name: string };
export type AssetRow = AssetTerms & {
  id: string;
  name: string;
  kind: AssetKind;
  disposedOn: Date | null;
  proceedsCents: number | null;
  assetAccountId: string;
  accumulatedAccountId: string | null;
  expenseAccountId: string | null;
  assetAccount: AccountRef;
  accumulatedAccount: AccountRef | null;
  expenseAccount: AccountRef | null;
};

const asAsset = <T extends { method: string; kind: string }>(a: T) => ({
  ...a,
  method: a.method as DepreciationMethod,
  kind: (a.kind in ASSET_KINDS ? a.kind : "OTHER") as AssetKind,
});

/** A building's whole life is hundreds of entries, written in one go. */
const WRITE_WAIT = { maxWait: 10_000, timeout: 30_000 };

// ── The entries, and making them match ──────────────────────────────────────

type Booked = { id: string; month: number; cents: number; date: Date; expenseAccountId: string | null; accumulatedAccountId: string | null };

/** Every depreciation entry of these assets, by asset id. */
async function bookedDepreciation(db: TenantDb, ids: string[]): Promise<Map<string, Booked[]>> {
  const out = new Map<string, Booked[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return out;
  const entries = await db.journalEntry.findMany({
    where: { clientReference: { startsWith: ids.length === 1 ? `${DEPRECIATION_PREFIX}${ids[0]}:` : DEPRECIATION_PREFIX } },
    select: {
      id: true,
      date: true,
      clientReference: true,
      lines: { select: { accountId: true, debitCents: true, creditCents: true, account: { select: { type: true } } } },
    },
    orderBy: { date: "asc" },
  });
  for (const e of entries) {
    const assetId = e.clientReference!.split(":")[1];
    const expense = e.lines.find((l) => l.account.type === "EXPENSE");
    const other = e.lines.find((l) => l !== expense);
    out.get(assetId)?.push({
      id: e.id,
      month: monthNo(e.date),
      date: e.date,
      cents: expense ? expense.debitCents - expense.creditCents : 0,
      expenseAccountId: expense?.accountId ?? null,
      accumulatedAccountId: other?.accountId ?? null,
    });
  }
  return out;
}

/** The entries to write and to take away, so that every open month holds what it should. */
function outOfStep(asset: AssetRow, booked: Booked[], lockedThrough: Date | null, through: number) {
  const isClosed = (no: number) => isLocked(monthEnd(no), lockedThrough);
  const closed = booked.filter((b) => isLocked(b.date, lockedThrough));
  const plan = depreciationPlan(asset, { through, isClosed, closedCents: closed.reduce((s, b) => s + b.cents, 0) });
  const stale: string[] = [];
  for (const b of booked) {
    if (closed.includes(b)) continue;
    const right =
      plan.get(b.month) === b.cents && b.expenseAccountId === asset.expenseAccountId && b.accumulatedAccountId === asset.accumulatedAccountId;
    if (right) plan.delete(b.month);
    else stale.push(b.id);
  }
  return { missing: [...plan], stale };
}

const throughFor = (asset: Pick<AssetRow, "disposedOn">, today: Date) =>
  // None in the month it goes: what is left then is part of the gain or loss.
  asset.disposedOn ? Math.min(lastWholeMonth(today), monthNo(asset.disposedOn) - 1) : lastWholeMonth(today);

/** One asset's entries put right, inside the caller's transaction, which holds the asset's row. */
async function putRight(tx: TenantDb, asset: AssetRow, today: Date): Promise<number> {
  const lockedThrough = await booksLockedThrough(tx);
  const booked = (await bookedDepreciation(tx, [asset.id])).get(asset.id)!;
  const { missing, stale } = outOfStep(asset, booked, lockedThrough, throughFor(asset, today));
  if (stale.length > 0) await tx.journalEntry.deleteMany({ where: { id: { in: stale } } });
  for (const [no, cents] of missing) {
    const amount = Math.abs(cents);
    const [debit, credit] = cents > 0 ? [asset.expenseAccountId!, asset.accumulatedAccountId!] : [asset.accumulatedAccountId!, asset.expenseAccountId!];
    await createJournalEntry(
      {
        date: monthEnd(no),
        memo: `Depreciation: ${asset.name}`,
        clientReference: `${DEPRECIATION_PREFIX}${asset.id}:${monthTag(no)}`,
        lines: [
          { accountId: debit, debitCents: amount },
          { accountId: credit, creditCents: amount },
        ],
      },
      tx
    );
  }
  return missing.length;
}

/** An asset's row, held for this transaction: two changes to one asset take turns. */
async function held(tx: TenantDb, id: string): Promise<AssetRow> {
  await tx.$queryRaw`SELECT "id" FROM "FixedAsset" WHERE "id" = ${id} FOR UPDATE`;
  const a = await tx.fixedAsset.findUnique({ where: { id }, select: ASSET_SELECT });
  if (!a) throw new Refused("That asset is no longer here.");
  return asAsset(a);
}

/**
 * Books every month of depreciation that is due and not booked, for each
 * asset still owned: after each sync, and from the Assets page. A month that
 * is booked already is left as it is, and a closed one is never written to.
 */
export async function bookDepreciation(db: WorkspaceDb, now = new Date()): Promise<{ booked: number }> {
  const assets = (await db.fixedAsset.findMany({ where: { disposedOn: null, method: "STRAIGHT_LINE" }, select: ASSET_SELECT })).map(asAsset);
  if (assets.length === 0) return { booked: 0 };
  const [today, lockedThrough, booked] = await Promise.all([
    companyToday(db, now),
    booksLockedThrough(db, { view: true }),
    bookedDepreciation(db, assets.map((a) => a.id)),
  ]);
  let n = 0;
  for (const a of assets) {
    const { missing, stale } = outOfStep(a, booked.get(a.id)!, lockedThrough, throughFor(a, today));
    if (missing.length === 0 && stale.length === 0) continue;
    n += await db.$tx(async (tx) => {
      const fresh = await held(tx, a.id);
      return fresh.disposedOn ? 0 : putRight(tx, fresh, today);
    }, WRITE_WAIT);
  }
  return { booked: n };
}

// ── The register ────────────────────────────────────────────────────────────

/** Adds an asset, or changes one, and books its depreciation to date. */
export async function saveAsset(
  db: WorkspaceDb,
  input: AssetInput,
  id?: string,
  now = new Date()
): Promise<{ ok: true; id: string; booked: number; assetAccount: string } | { ok: false; error: string }> {
  const depreciates = input.method === "STRAIGHT_LINE";
  const terms = {
    name: input.name,
    kind: input.kind,
    costCents: input.costCents,
    salvageCents: depreciates ? input.salvageCents : 0,
    method: input.method,
    lifeMonths: depreciates ? input.lifeMonths : null,
    inServiceOn: startOfDay(input.inServiceOn),
    openingDepreciationCents: input.openingDepreciationCents,
    depreciateFrom: depreciates && input.depreciateFrom ? startOfDay(input.depreciateFrom) : null,
  };
  const problem = assetProblem(terms);
  if (problem) return { ok: false, error: problem };
  if (depreciates && firstMonth(terms) < monthNo(FAR_PAST)) {
    return { ok: false, error: `Reports start in ${formatMonthYear(FAR_PAST)}. Say how much depreciation was already taken, and go on from a month since then.` };
  }
  try {
    return await db.$tx(async (tx) => {
      if (!id) {
        // Not twice from a call sent again, or a form submitted from two tabs.
        await oneAtATime(tx);
        const same = await tx.fixedAsset.findFirst({ where: { name: terms.name, costCents: terms.costCents, inServiceOn: terms.inServiceOn }, select: { id: true } });
        if (same) throw new Refused(`${terms.name} is here already, with that cost and day. If this is another one, give it its own name.`);
      }
      const today = await companyToday(tx, now);
      if (terms.inServiceOn.getTime() > today.getTime()) throw new Refused("That day hasn't come yet. Add it once it is in use.");
      const before = id ? await held(tx, id) : null;
      if (before?.disposedOn) throw new Refused(`${before.name} is gone since ${formatDate(before.disposedOn)}. Undo that first, then change it.`);
      const lockedThrough = await booksLockedThrough(tx);
      const closedOnes = before ? (await bookedDepreciation(tx, [before.id])).get(before.id)!.filter((b) => isLocked(b.date, lockedThrough)) : [];

      // The months before the close can't be written to. For one added late,
      // what they should have held is a question for a person, not a lump in
      // the first open month.
      const newStart = !before || before.method === "NONE" || firstMonth(before) !== firstMonth(terms);
      if (depreciates && newStart && closedOnes.length === 0 && isLocked(monthEnd(firstMonth(terms)), lockedThrough)) {
        throw new Refused(
          `The books are closed through ${formatDate(lockedThrough!)}. Say how much depreciation was already taken (0 if none) and go on from a month after that.`
        );
      }

      const asset = await account(tx, input.assetAccountId, EQUIPMENT, "ASSET");
      const accumulated = depreciates ? await account(tx, input.accumulatedAccountId, ACCUMULATED, "ASSET") : null;
      const expense = depreciates ? await account(tx, input.expenseAccountId, DEPRECIATION, "EXPENSE") : null;
      if (accumulated && accumulated.id === asset.id) throw new Refused("Its depreciation needs an account of its own, beside the one its cost is on.");
      if (closedOnes.length > 0 && (accumulated?.id !== before!.accumulatedAccountId || expense?.id !== before!.expenseAccountId)) {
        throw new Refused(`Some of its depreciation is in the closed period, so it stays on the accounts it has. ${lockedMessage(lockedThrough!)}`);
      }
      const data = { ...terms, assetAccountId: asset.id, accumulatedAccountId: accumulated?.id ?? null, expenseAccountId: expense?.id ?? null };
      const saved = before
        ? await tx.fixedAsset.update({ where: { id: before.id }, data, select: { id: true } })
        : await tx.fixedAsset.create({ data, select: { id: true } });
      const booked = await putRight(tx, await held(tx, saved.id), today);
      return { ok: true as const, id: saved.id, booked, assetAccount: `${asset.code} ${asset.name}` };
    }, WRITE_WAIT);
  } catch (e) {
    return fail(e);
  }
}

async function account(tx: TenantDb, id: string | null, want: Wanted, type: "ASSET" | "EXPENSE"): Promise<AccountRef> {
  if (!id) return ownAccount(tx, want);
  const a = await tx.account.findUnique({ where: { id }, select: { id: true, code: true, name: true, type: true, isArchived: true, isCash: true, currency: true } });
  if (!a) throw new Refused("Account not found.");
  if (a.isArchived) throw new Refused(`${a.code} ${a.name} is archived.`);
  if (a.type !== type) throw new Refused(type === "ASSET" ? `${a.code} ${a.name} isn't an asset account.` : "Depreciation is an expense: pick an expense account.");
  if (isReservedCode(a.code) || (type === "ASSET" && isCashAccount(a)) || a.currency.toUpperCase() !== "USD") {
    throw new Refused(`${a.code} ${a.name} is used for something else. Pick another account.`);
  }
  return a;
}

/**
 * Takes an asset off the register, with its depreciation, as if it had never
 * been added: for one entered by mistake. One that was sold or scrapped is
 * disposed of instead.
 */
export async function removeAsset(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const a = await held(tx, id);
      if (a.disposedOn) throw new Refused("It has been disposed of. Undo that first.");
      const booked = (await bookedDepreciation(tx, [id])).get(id)!;
      const lockedThrough = await booksLockedThrough(tx);
      if (booked.some((b) => isLocked(b.date, lockedThrough))) {
        throw new Refused(`Some of its depreciation is in the closed period. If it was sold or scrapped, record that instead. ${lockedMessage(lockedThrough!)}`);
      }
      await tx.journalEntry.deleteMany({ where: { id: { in: booked.map((b) => b.id) } } });
      await tx.fixedAsset.delete({ where: { id } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Sold, traded in or scrapped. Its cost and its depreciation come off the
 * books, and the difference from what it fetched is a gain or a loss. What it
 * fetched is left on the asset's account for the bank's deposit to clear.
 */
export async function disposeAsset(
  db: WorkspaceDb,
  id: string,
  input: { on: Date; proceedsCents: number },
  now = new Date()
): Promise<{ ok: true; gainCents: number; assetAccount: string } | { ok: false; error: string }> {
  const on = startOfDay(input.on);
  if (!Number.isSafeInteger(input.proceedsCents) || input.proceedsCents < 0) return { ok: false, error: "Type what it fetched, or 0." };
  try {
    return await db.$tx(async (tx) => {
      const today = await companyToday(tx, now);
      const a = await held(tx, id);
      if (a.disposedOn) throw new Refused(`It has been gone since ${formatDate(a.disposedOn)}.`);
      if (on.getTime() > today.getTime()) throw new Refused("That day hasn't come yet. Record it on the day.");
      if (on.getTime() < a.inServiceOn.getTime()) throw new Refused("That is before it went into service.");
      const lockedThrough = await booksLockedThrough(tx);
      if (isLocked(on, lockedThrough)) throw new Refused(lockedMessage(lockedThrough!));
      const gone = { ...a, disposedOn: on };
      await putRight(tx, gone, today);
      const booked = (await bookedDepreciation(tx, [id])).get(id)!.reduce((s, b) => s + b.cents, 0);
      const { offAssetCents, offAccumulatedCents, gainCents } = disposalAmounts({
        costCents: a.costCents,
        accumulatedCents: a.openingDepreciationCents + booked,
        proceedsCents: input.proceedsCents,
      });
      const side = (accountId: string, creditCents: number): JournalLineInput[] =>
        creditCents === 0 ? [] : [creditCents > 0 ? { accountId, creditCents } : { accountId, debitCents: -creditCents }];
      const lines = [
        ...(a.accumulatedAccountId ? side(a.accumulatedAccountId, -offAccumulatedCents) : []),
        ...side(a.assetAccountId, offAssetCents),
        ...(gainCents === 0 ? [] : side((await ownAccount(tx, DISPOSAL_GAIN)).id, gainCents)),
      ];
      // Sold for exactly its cost, and never depreciated: the deposit alone clears it.
      if (lines.length > 0) {
        await createJournalEntry(
          {
            date: on,
            memo: input.proceedsCents > 0 ? `${a.name} sold for ${formatUSD(input.proceedsCents)}` : `${a.name} scrapped`,
            clientReference: `${DISPOSAL_PREFIX}${id}`,
            lines,
          },
          tx
        );
      }
      await tx.fixedAsset.update({ where: { id }, data: { disposedOn: on, proceedsCents: input.proceedsCents } });
      return { ok: true as const, gainCents, assetAccount: `${a.assetAccount.code} ${a.assetAccount.name}` };
    }, WRITE_WAIT);
  } catch (e) {
    return fail(e);
  }
}

/** Takes a disposal back, and goes on with the depreciation. */
export async function undoDisposal(db: WorkspaceDb, id: string, now = new Date()): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const a = await held(tx, id);
      if (!a.disposedOn) throw new Refused("It hasn't been disposed of.");
      const lockedThrough = await booksLockedThrough(tx);
      if (isLocked(a.disposedOn, lockedThrough)) throw new Refused(lockedMessage(lockedThrough!));
      await tx.journalEntry.deleteMany({ where: { clientReference: `${DISPOSAL_PREFIX}${id}` } });
      await tx.fixedAsset.update({ where: { id }, data: { disposedOn: null, proceedsCents: null } });
      await putRight(tx, { ...a, disposedOn: null, proceedsCents: null }, await companyToday(tx, now));
    }, WRITE_WAIT);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── Reading ─────────────────────────────────────────────────────────────────

export type AssetStanding = {
  asset: AssetRow;
  /** Depreciation taken by now: before these books, and booked here. */
  accumulatedCents: number;
  /** Cost less that; nothing once it is gone. */
  bookValueCents: number;
  monthlyCents: number;
  /** The month its depreciation ends, or null for what isn't depreciated. */
  endsOn: Date | null;
  /** Months due and not booked yet. */
  notBooked: number;
  years: AssetYear[];
  /** On a disposal: the gain, or the loss when negative. */
  gainCents: number | null;
};

export async function assetStandings(db: TenantDb, today: Date, id?: string): Promise<AssetStanding[]> {
  const assets = (await db.fixedAsset.findMany({ where: id ? { id } : {}, select: ASSET_SELECT, orderBy: [{ inServiceOn: "asc" }, { name: "asc" }] })).map(asAsset);
  const [booked, lockedThrough] = await Promise.all([bookedDepreciation(db, assets.map((a) => a.id)), booksLockedThrough(db, { view: true })]);
  return assets.map((asset) => {
    const entries = booked.get(asset.id)!;
    const accumulatedCents = asset.openingDepreciationCents + entries.reduce((s, b) => s + b.cents, 0);
    const ends = finalMonth(asset);
    return {
      asset,
      accumulatedCents,
      bookValueCents: asset.disposedOn ? 0 : asset.costCents - accumulatedCents,
      monthlyCents: depreciationBy(asset, firstMonth(asset)),
      endsOn: ends === null ? null : monthEnd(ends),
      notBooked: asset.disposedOn ? 0 : outOfStep(asset, entries, lockedThrough, throughFor(asset, today)).missing.length,
      years: depreciationByYear(asset, asset.disposedOn ? monthNo(asset.disposedOn) - 1 : null),
      gainCents: asset.disposedOn ? disposalAmounts({ costCents: asset.costCents, accumulatedCents, proceedsCents: asset.proceedsCents ?? 0 }).gainCents : null,
    };
  });
}

export type AccountCheck = { account: AccountRef; registerCents: number; ledgerCents: number };

/**
 * The asset accounts whose balance isn't the cost of what the register says
 * is there: a purchase filed to an expense, one nobody added here, or a sale
 * whose deposit isn't filed to the account yet.
 */
export async function accountsApart(db: TenantDb, standings: AssetStanding[], today: Date): Promise<AccountCheck[]> {
  const checks = new Map<string, AccountCheck>();
  for (const { asset } of standings) {
    const c = checks.get(asset.assetAccountId) ?? { account: asset.assetAccount, registerCents: 0, ledgerCents: 0 };
    if (!asset.disposedOn) c.registerCents += asset.costCents;
    checks.set(asset.assetAccountId, c);
  }
  if (checks.size === 0) return [];
  for (const b of await accountBalances(db, { to: endOfDay(today) })) {
    const c = checks.get(b.id);
    if (c) c.ledgerCents = b.signedCents;
  }
  return [...checks.values()].filter((c) => c.registerCents !== c.ledgerCents);
}

/** "Van, $28,000.00, in service Mar 2, 2026, over 60 months", for the activity log. */
export function assetLabel(a: Pick<AssetRow, "name" | "costCents" | "inServiceOn" | "lifeMonths">): string {
  return `${a.name}, ${formatUSD(a.costCents)}, in service ${formatDate(a.inServiceOn)}${a.lifeMonths ? `, over ${a.lifeMonths} months` : ", not depreciated"}`;
}
