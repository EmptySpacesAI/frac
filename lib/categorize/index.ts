// The categoriser the sync code books with. Built once per sync or rebuild
// from what the workspace knows (its learned rules, its people, its chart),
// then asked for an account id per transaction.

import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { systemDb } from "@/lib/db";
import { isCategoryType, isFeedBank, MERCURY_CHECKING_CODE, RAMP_CARD_CODE, RESERVED_CODES } from "@/lib/accounts";
import { mercuryIsLive } from "@/lib/settings";
import { readLinks } from "@/lib/simplefinLinks";
import { isGenericKey } from "./normalize";
import { ENTITY_TYPES, isEntityType } from "@/lib/companyProfile";
import {
  DUE_TO_FOUNDERS_CODE,
  decide,
  ownerDecidedCodes,
  type Direction,
  type Knowledge,
  UNCATEGORIZED_EXPENSE_CODE,
  UNCATEGORIZED_INCOME_CODE,
} from "./decide";

export { type Knowledge } from "./decide";

export type Categorizer = {
  /**
   * Account id for money going out: an expense, or a liability being repaid.
   * `amountCents` (positive) lets a repayment to a founder clear 2600 Due to
   * Founders rather than count as compensation.
   */
  outflow(description: string, fallbackCode?: string, amountCents?: number, hintCode?: string): string;
  /**
   * Account id for money coming in: revenue, a reward, a founder's loan…
   * `amountCents` (positive) adds a founder's loan to what the company owes
   * them, so a repayment later in the same sync or rebuild clears it.
   */
  inflow(description: string, fallbackCode?: string, amountCents?: number): string;
  /**
   * A restore point for what is owed to the founders: a caller whose
   * transaction rolled back calls the returned function before retrying, so
   * the rows it replays don't count a loan or a repayment twice.
   */
  checkpoint(): () => void;
  /**
   * What entries this categoriser does not book have put on 2600 by the day
   * of the row about to be decided, in cents owed (negative: the founders owe
   * the company). A rebuild sets it as its replay moves through the dates, so
   * a cost a founder paid in June isn't there to be "repaid" by a payment in
   * February. The whole figure each time, not a change: a chunk that rolled
   * back and replays sets it again and counts nothing twice.
   */
  owedOutside(cents: number): void;
  /** The Uncategorized bucket's id for a direction: 6900 for money out, 4990 for money in. */
  uncategorized(direction: Direction): string;
};

/**
 * A categoriser over an account map and a body of knowledge. `fallbackCode` is
 * what the feed itself says the transaction is (Brex marks fees as FEE) and
 * beats the vendor table and the people match — the bank knows better than a
 * keyword. It does not beat a rule the workspace taught: docs/bookkeeping.md's order of
 * trust puts what a person decided first, and a person who moved "Brex
 * monthly fee" to Software meant it (L14). A code the chart lacks resolves to
 * Uncategorized rather than throwing mid-sync.
 *
 * `hintCode` is a feed's weaker opinion — Ramp's spend category, which comes
 * from the merchant's card-network code and is coarser than our chart. It
 * only beats Uncategorized: the vendor table knows that OpenAI is cloud
 * spend where the card network says "software".
 */
export function makeCategorizer(byCode: Map<string, string>, knowledge: Knowledge): Categorizer {
  // What the company still owes its founders, drawn down as this categoriser
  // books repayments — one sync or rebuild sees each dollar repaid once.
  // Signed, as 2600's balance is: where the founders have been paid back more
  // than this categoriser has seen them lend (the loan is a row still to be
  // replayed, the repayment typed by hand), the loan brings it back to zero
  // rather than standing as owed a second time. Nothing is owed below zero.
  let owed = knowledge.owedToFoundersCents ?? 0;
  let outside = 0;
  const dueToFounders = byCode.get(DUE_TO_FOUNDERS_CODE);

  function bucket(direction: Direction): string {
    const code = direction === "OUT" ? UNCATEGORIZED_EXPENSE_CODE : UNCATEGORIZED_INCOME_CODE;
    const id = byCode.get(code);
    if (!id) throw new Error(`Missing required account code: ${code}`);
    return id;
  }

  function resolve(
    direction: Direction,
    description: string,
    fallbackCode?: string,
    amountCents?: number,
    hintCode?: string
  ): string {
    const uncategorized = bucket(direction);
    // A learned rule first (decide() asks it before anything else), then the
    // caller's fallback, then what the words say.
    const d = decide({ description, direction }, knowledge);
    if (d.via === "rule") {
      // A rule onto 2600 moves what is owed like any other line there: a loan
      // it files counts for the repayments booked after it in this sync or
      // rebuild, which have not read it in the balance.
      if (d.accountId === dueToFounders) owed += direction === "IN" ? Math.abs(amountCents ?? 0) : -Math.abs(amountCents ?? 0);
      return d.accountId;
    }
    if (fallbackCode) return byCode.get(fallbackCode) ?? uncategorized;
    // Money to a founder while the company owes them (they paid something
    // personally, booked to 2600) is the company paying them back: it clears
    // the debt rather than being expensed a second time as compensation. More
    // than is owed is both, which only a person can split — Uncategorized.
    // Money in from a founder is a loan (2600): owed grows, for the
    // repayments booked after it in this sync or rebuild.
    // (Only where an owner's money in is a loan: a sole proprietor's is
    // capital, which nothing repays.)
    if (d.via === "person" && direction === "IN" && d.code === DUE_TO_FOUNDERS_CODE) owed += Math.abs(amountCents ?? 0);
    const owedNow = Math.max(0, owed + outside);
    if (d.via === "person" && direction === "OUT" && owedNow > 0) {
      const amount = Math.abs(amountCents ?? 0);
      if (amount > 0 && amount <= owedNow) {
        owed -= amount;
        return dueToFounders ?? uncategorized;
      }
      return uncategorized;
    }
    if (d.via === "fallback" && hintCode && byCode.get(hintCode)) return byCode.get(hintCode)!;
    return byCode.get(d.code) ?? uncategorized;
  }
  return {
    outflow: (description, fallbackCode, amountCents, hintCode) =>
      resolve("OUT", description, fallbackCode, amountCents, hintCode),
    inflow: (description, fallbackCode, amountCents) => resolve("IN", description, fallbackCode, amountCents),
    checkpoint: () => {
      const saved = owed;
      return () => {
        owed = saved;
      };
    },
    owedOutside: (cents) => {
      outside = cents;
    },
    uncategorized: bucket,
  };
}

/**
 * A running total by day: given amounts with their dates, the sum of those
 * dated on or before a day. What the rebuild asks of the 2600 lines it does
 * not replay — a line on a row's own day counts, as a founder who paid a cost
 * and was paid back the same day did so in that order.
 */
export function owedByDay(lines: Array<{ date: Date; cents: number }>): (day: Date) => number {
  const sorted = [...lines].sort((a, b) => a.date.getTime() - b.date.getTime());
  const days: number[] = [];
  const totals: number[] = [];
  let total = 0;
  for (const l of sorted) {
    total += l.cents;
    if (days[days.length - 1] === l.date.getTime()) totals[totals.length - 1] = total;
    else {
      days.push(l.date.getTime());
      totals.push(total);
    }
  }
  return (day) => {
    // The last day on or before `day`, by bisection.
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid] <= day.getTime()) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? 0 : totals[lo - 1];
  };
}

/** Where an owner's money books for a company of this type; undefined keeps the corporation's 2600 and 5210. */
export function ownerCodesOf(entityType: string | null | undefined): { in: string; out: string } | undefined {
  if (!isEntityType(entityType)) return undefined;
  const { ownerIn, ownerOut } = ENTITY_TYPES[entityType];
  return { in: ownerIn, out: ownerOut };
}

/**
 * Who the founders are: the owners' names, and the company's own name to drop
 * from them. Workspace and Membership are global tables (docs/workspaces.md),
 * so they are read through systemDb, scoped by id.
 * Owners only: a member is someone working in the books, not a founder.
 */
export async function loadFounders(workspaceId: string): Promise<Pick<Knowledge, "people" | "workspaceName">> {
  const workspace = await systemDb.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      name: true,
      memberships: { where: { role: "OWNER" }, select: { user: { select: { name: true } } } },
    },
  });
  return {
    people: (workspace?.memberships ?? []).map((m) => m.user.name).filter(Boolean),
    workspaceName: workspace?.name,
  };
}

/** Everything the workspace has taught the categoriser, plus who its founders are. */
export async function loadKnowledge(db: WorkspaceDb | TenantDb, workspaceId: string): Promise<Knowledge> {
  const [rules, founders, dueToFounders, ramp] = await Promise.all([
    db.categoryRule.findMany({
      select: {
        matchKey: true,
        direction: true,
        accountId: true,
        account: { select: { code: true, name: true, type: true, isCash: true } },
      },
    }),
    loadFounders(workspaceId),
    db.journalLine.aggregate({
      where: { account: { code: DUE_TO_FOUNDERS_CODE } },
      _sum: { debitCents: true, creditCents: true },
    }),
    db.workspaceSettings.findFirst({ select: { rampClientSecret: true, entityType: true, simplefinAccessUrl: true, simplefinAccounts: true } }),
  ]);
  // The bank accounts SimpleFIN feeds: any cash account on the chart, by the link and not by a code.
  const simplefinFed = new Set(ramp?.simplefinAccessUrl ? Object.values(readLinks(ramp.simplefinAccounts)).map((l) => l.accountId) : []);
  const ownerCodes = ownerCodesOf(ramp?.entityType);
  // Only asked when a rule points at 1070: until Mercury feeds it, it's a bank like any other.
  const mercuryLive = rules.some((r) => r.account.code === MERCURY_CHECKING_CODE) ? await mercuryIsLive(db) : true;
  return {
    // A rule onto a bank would book every future transfer from that
    // counterparty a second time (deep review H4). New ones are refused when
    // taught; one written before that rule is ignored here (A4-20). So is one
    // onto the Ramp card while Ramp books its own payments — taught, say,
    // while its payments were filed by hand (lib/syncRamp.ts). And one onto a
    // bank account SimpleFIN has been linked to since. A rule whose key is only
    // the bank's wording, taught before such keys were refused, files
    // unrelated payees together and is ignored too.
    rules: new Map(
      rules
        .filter((r) => !isFeedBank(r.account, mercuryLive))
        .filter((r) => !simplefinFed.has(r.accountId))
        .filter((r) => !isGenericKey(r.matchKey))
        .filter((r) => !(ramp?.rampClientSecret && r.account.code === RAMP_CARD_CODE))
        .map((r) => [`${r.direction}:${r.matchKey}`, r.accountId])
    ),
    founderAccountIds: new Set(
      rules.filter((r) => ownerDecidedCodes(ownerCodes).includes(r.account.code)).map((r) => r.accountId)
    ),
    ownerCodes,
    ...founders,
    owedToFoundersCents:
      Number(dueToFounders._sum.creditCents ?? 0) - Number(dueToFounders._sum.debitCents ?? 0),
  };
}

/**
 * The categoriser for a sync or a rebuild. A rebuild passes what is owed to
 * the founders *outside* the entries it is about to replay: the current 2600
 * balance already has those entries' loans and repayments in it, and
 * replaying them against it would count each repayment twice (lib/rebuild.ts).
 */
export async function buildCategorizer(
  db: WorkspaceDb,
  opts: { owedToFoundersCents?: number } = {}
): Promise<Categorizer> {
  const [accounts, knowledge] = await Promise.all([
    db.account.findMany({ where: { isArchived: false }, select: { id: true, code: true, type: true } }),
    loadKnowledge(db, db.workspaceId),
  ]);
  if (opts.owedToFoundersCents !== undefined) knowledge.owedToFoundersCents = opts.owedToFoundersCents;
  // A vendor's code names an income or expense account. A founder's own
  // account could re-code 5000 and reuse it for, say, a loan; the vendor
  // table would then book SaaS charges onto a liability (A4-19). Reserved
  // codes can't be re-coded, so those are the chart's own.
  // An owner's capital and draws (lib/companyProfile.ts) are equity, and are
  // booked to only while they still are.
  const owners = ownerDecidedCodes(knowledge.ownerCodes);
  const usable = accounts.filter((a) => isCategoryType(a.type) || RESERVED_CODES.has(a.code) || (a.type === "EQUITY" && owners.includes(a.code)));
  return makeCategorizer(new Map(usable.map((a) => [a.code, a.id])), knowledge);
}
