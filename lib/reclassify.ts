import type { TenantDb } from "@/lib/db";
import { lockForEdit } from "@/lib/journal";
import { entryItem, moveTick, transactionItem } from "@/lib/statements";

// Reclassifying a closed-period transaction (S34) books a correcting entry
// dated today; lib/journalEdits.ts → reclassifyLine writes them. This file
// finds them again: where a reclassified line's amount sits now, and folding
// them back into the line once the books reopen. No lock import — lib/lock.ts
// calls the fold.

// A correcting entry's clientReference names the line it reclassifies and its
// place in that line's chain: "reclass:<lineId>:<n>". That is what lets a
// second reclassify move the amount from where it sits now rather than from
// the original account again, and the page show where it sits now. Callers'
// own references can't start with it (lib/manual.ts). A `startsWith` on it
// is LIKE 'reclass:%', which an en_US btree can't seek; the unique
// (workspaceId, clientReference) index still bounds the scan to the one
// company's entries, read from the index (L113).
export const RECLASS_PREFIX = "reclass:";
export const reclassRef = (lineId: string, n: number) => `${RECLASS_PREFIX}${lineId}:${n}`;

/** The line a correcting entry's reference names, or null when it isn't one. */
export function reclassifiedLineId(clientReference: string | null): string | null {
  if (!clientReference?.startsWith(RECLASS_PREFIX)) return null;
  const rest = clientReference.slice(RECLASS_PREFIX.length);
  const i = rest.lastIndexOf(":");
  return i > 0 ? rest.slice(0, i) : null;
}

type Correction = {
  id: string;
  date: Date;
  n: number;
  /** The line of the correction that holds the amount now, and the one it came off. */
  to: { id: string; accountId: string };
  from: { id: string; accountId: string };
  /** When it was itself reversed: only ever set on one asked for with `reversed`. */
  reversedOn: Date | null;
};

/**
 * The correcting entries standing against each line, oldest first. A
 * reversed correction no longer moves anything and is left out. The amount's
 * side tells the two lines apart: money out sat on the debit side, so the
 * correction's debit line is where it went.
 *
 * `reversed`: those too, with the day they were. They moved the amount until
 * then, which is for a statement of some earlier day to know.
 */
export async function correctionsOf(db: TenantDb, lineIds: string[], opts: { reversed?: boolean } = {}): Promise<Map<string, Correction[]>> {
  const out = new Map<string, Correction[]>();
  if (lineIds.length === 0) return out;
  const [originals, entries] = await Promise.all([
    db.journalLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, debitCents: true } }),
    db.journalEntry.findMany({
      // A page of closed rows asks about hundreds of lines; corrections are
      // few, so past a handful one prefix scan beats a LIKE per line, and the
      // lines not asked about are dropped below (re-sweep #3).
      where: {
        ...(lineIds.length <= 20
          ? { OR: lineIds.map((id) => ({ clientReference: { startsWith: `${RECLASS_PREFIX}${id}:` } })) }
          : { clientReference: { startsWith: RECLASS_PREFIX } }),
        ...(opts.reversed ? {} : { reversedBy: null }),
      },
      select: {
        id: true,
        date: true,
        clientReference: true,
        reversedBy: { select: { date: true } },
        lines: { select: { id: true, accountId: true, debitCents: true } },
      },
    }),
  ]);
  const wasDebit = new Map(originals.map((l) => [l.id, l.debitCents > 0]));
  for (const e of entries) {
    const lineId = reclassifiedLineId(e.clientReference);
    if (!lineId || !wasDebit.has(lineId) || e.lines.length !== 2) continue;
    const n = Number(e.clientReference!.slice(e.clientReference!.lastIndexOf(":") + 1));
    const [a, b] = e.lines;
    const aIsDebit = a.debitCents > 0;
    const [to, from] = aIsDebit === wasDebit.get(lineId) ? [a, b] : [b, a];
    const list = out.get(lineId) ?? [];
    list.push({ id: e.id, date: e.date, n, to: { id: to.id, accountId: to.accountId }, from: { id: from.id, accountId: from.accountId }, reversedOn: e.reversedBy?.date ?? null });
    out.set(lineId, list);
  }
  for (const list of out.values()) list.sort((x, y) => x.n - y.n);
  return out;
}

/** The next place in a line's chain — past every correction, reversed ones too, since the reference is unique. */
export async function nextReclassN(db: TenantDb, lineId: string): Promise<number> {
  const all = await db.journalEntry.findMany({
    where: { clientReference: { startsWith: `${RECLASS_PREFIX}${lineId}:` } },
    select: { clientReference: true },
  });
  return Math.max(0, ...all.map((e) => Number(e.clientReference!.slice(e.clientReference!.lastIndexOf(":") + 1)) || 0)) + 1;
}

/**
 * Where each reclassified line's amount sits now — the account of its latest
 * standing correction. Lines never reclassified are absent.
 */
export async function reclassifiedTo(
  db: TenantDb,
  lineIds: string[]
): Promise<Map<string, { id: string; code: string; name: string; type: string }>> {
  const chains = await correctionsOf(db, lineIds);
  // Most pages have none: no account read, and no scoped transaction for it.
  if (chains.size === 0) return new Map();
  const latest = new Map([...chains].map(([lineId, list]) => [lineId, list[list.length - 1].to.accountId]));
  const accounts = await db.account.findMany({
    where: { id: { in: [...new Set(latest.values())] } },
    select: { id: true, code: true, name: true, type: true },
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out = new Map<string, { id: string; code: string; name: string; type: string }>();
  for (const [lineId, accountId] of latest) {
    const a = byId.get(accountId);
    if (a) out.set(lineId, a);
  }
  return out;
}

/**
 * Row locks for the fold below, taken by the reopen before it touches the
 * settings row: every correction, its reversal, and the line it corrects, in
 * lockForEdit's order. Reversing a correction locks that entry and then reads
 * the books lock; a reopen that changed the lock first and came for the entry
 * after would wait on it while it waited on the reopen, and Postgres would
 * abort one of the two.
 */
export async function lockReclassifications(tx: TenantDb): Promise<void> {
  const refs = await tx.journalEntry.findMany({
    where: { clientReference: { startsWith: RECLASS_PREFIX } },
    select: { id: true, clientReference: true, reversedBy: { select: { id: true } } },
  });
  if (refs.length === 0) return;
  await lockForEdit(tx, {
    entryIds: refs.flatMap((r) => (r.reversedBy ? [r.id, r.reversedBy.id] : [r.id])),
    lineIds: refs.map((r) => reclassifiedLineId(r.clientReference)).filter((id): id is string => !!id),
  });
}

/**
 * Once the books reopen, a correction has nothing left to protect: the
 * original line can simply be moved. Each reclassified line goes to where its
 * chain left it and the chain's entries are deleted — no account's balance
 * changes, only the date the amount is booked on (back to the transaction's
 * own). A correction someone reversed goes too, with its reversal: the two
 * net to zero, and left standing, deleting the reversal later would stand the
 * correction up again against a line that is open. Keeps "a correction
 * stands only against a closed line" true, which is what lets every edit of
 * an open line ignore corrections. Runs inside the reopen's transaction.
 */
export async function foldReclassifications(tx: TenantDb): Promise<number> {
  const refs = await tx.journalEntry.findMany({
    where: { clientReference: { startsWith: RECLASS_PREFIX } },
    select: { id: true, clientReference: true, reversedBy: { select: { id: true } } },
  });
  const lineIds = [...new Set(refs.map((r) => reclassifiedLineId(r.clientReference)).filter((id): id is string => !!id))];
  const chains = await correctionsOf(tx, lineIds);
  // A statement per target account and one delete, not three per line: a
  // company with many corrections reopened inside one transaction's time.
  const byTarget = new Map<string, string[]>();
  for (const [lineId, chain] of chains) {
    const to = chain[chain.length - 1].to.accountId;
    byTarget.set(to, [...(byTarget.get(to) ?? []), lineId]);
  }
  for (const [accountId, ids] of byTarget) await tx.journalLine.updateMany({ where: { id: { in: ids } }, data: { accountId } });
  const lines = chains.size
    ? await tx.journalLine.findMany({
        where: { id: { in: [...chains.keys()] } },
        select: { id: true, journalEntry: { select: { id: true, transaction: { select: { id: true } } } } },
      })
    : [];
  // On a card's statement, the correction's tick is the line's now. Few
  // corrections are ticked, so only those are moved.
  const ticked = new Set(
    chains.size
      ? (
          await tx.statementLine.findMany({
            where: { itemKey: { in: [...chains.values()].map((chain) => entryItem(chain[chain.length - 1].id)) } },
            select: { itemKey: true },
          })
        ).map((t) => t.itemKey)
      : []
  );
  for (const { id, journalEntry } of lines) {
    const chain = chains.get(id);
    const last = chain?.[chain.length - 1];
    if (!last || !ticked.has(entryItem(last.id))) continue;
    const item = journalEntry.transaction ? transactionItem(journalEntry.transaction.id) : entryItem(journalEntry.id);
    await moveTick(tx, entryItem(last.id), item, last.to.accountId);
  }
  const folded = [...chains.values()].flatMap((chain) => chain.map((c) => c.id));
  if (folded.length > 0) await tx.journalEntry.deleteMany({ where: { id: { in: folded } } });
  const undone = refs.flatMap((r) => (r.reversedBy && reclassifiedLineId(r.clientReference) ? [r.id, r.reversedBy.id] : []));
  if (undone.length > 0) await tx.journalEntry.deleteMany({ where: { id: { in: undone } } });
  return chains.size;
}
