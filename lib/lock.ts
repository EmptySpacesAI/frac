import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { foldReclassifications, lockReclassifications } from "@/lib/reclassify";
import { ensureWorkspaceSettings, updateWorkspaceSettings } from "@/lib/settings";
import { endOfDay, formatDate } from "@/lib/period";
import { companyToday } from "@/lib/companyClock";
import { fail, type Result } from "@/lib/result";

// Closing the books. Once a year's return is filed, the numbers it was filed
// from must not drift: every action that changes a booked amount dated in the
// closed period refuses, with a message that says where to reopen. Syncs are
// not blocked — a transaction the bank posts late is a fact, and hiding it
// would be worse than a closed period moving — so the Year-end page counts
// what has landed in the closed period since it was closed.

// The lock's two columns only. Reading it through workspaceSettings() decrypted
// all three bank tokens on every page view and inside every edit — and one
// token the key couldn't open (a rotated key, a dump restored without it)
// then broke every page, Integrations included, where it would be re-entered
// (sweep S59).
//
// FOR SHARE: an edit reads the lock inside its own transaction, and a close
// is an UPDATE of this row — so the close waits for the edits that read
// "open" to commit, rather than one landing in the period just after it was
// closed, uncounted by landedSince (A1-19). Outside a transaction the share
// lock is released at once. (A report on one REPEATABLE READ snapshot must
// not read it: a concurrent update would fail the snapshot.) A page that only
// shows the lock reads it plainly (`view`): there the share lock bought
// nothing but a row lock per page view, queued behind any close (L111).
type LockRow = { booksLockedThrough: Date | null; booksLockedAt: Date | null; booksLandedCarried: number };

async function lockRow(db: TenantDb, share: boolean): Promise<LockRow | null> {
  const rows = share
    ? await db.$queryRaw<LockRow[]>`
        SELECT "booksLockedThrough", "booksLockedAt", "booksLandedCarried" FROM "WorkspaceSettings" WHERE "WorkspaceSettings"."workspaceId" = current_workspace_id() FOR SHARE`
    : await db.$queryRaw<LockRow[]>`
        SELECT "booksLockedThrough", "booksLockedAt", "booksLandedCarried" FROM "WorkspaceSettings" WHERE "WorkspaceSettings"."workspaceId" = current_workspace_id()`;
  return rows[0] ?? null;
}

/** Entries dated on or before `through` that were made after `at`. */
async function landedAfter(db: TenantDb, through: Date, at: Date | null): Promise<number> {
  if (!at) return 0;
  return db.journalEntry.count({ where: { date: { lte: through }, createdAt: { gt: at } } });
}

/**
 * Makes a company's other writers wait until this transaction ends: for "add
 * it unless it is there", which two calls at once would each find missing.
 * First thing in the transaction: the books lock is on the same row, and
 * taking it FOR SHARE before this is how two of them would deadlock.
 */
export async function oneAtATime(tx: TenantDb): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "WorkspaceSettings" WHERE "WorkspaceSettings"."workspaceId" = current_workspace_id() FOR UPDATE`;
}

/**
 * End of the last closed day, or null when the books are open all the way
 * back. `view`: for showing it, never for an edit deciding by it.
 */
export async function booksLockedThrough(db: TenantDb, opts: { view?: boolean } = {}): Promise<Date | null> {
  return (await lockRow(db, !opts.view))?.booksLockedThrough ?? null;
}

type BooksLock = { through: Date; since: Date | null; landedSince: number };

/**
 * The lock with what has happened to the closed period since: entries dated
 * inside it that were created after it was closed — a bank posting late, a
 * first sync of a newly connected account reaching back. Those change the
 * closed numbers, and the Year-end page says so rather than hiding it. A close
 * extended to a later year keeps what had landed before it (R-L45).
 */
export async function booksLock(db: TenantDb): Promise<BooksLock | null> {
  // For the Year-end page and the MCP tools to show; no edit decides by it.
  const s = await lockRow(db, false);
  if (!s?.booksLockedThrough) return null;
  const landedSince = s.booksLandedCarried + (await landedAfter(db, s.booksLockedThrough, s.booksLockedAt));
  return { through: s.booksLockedThrough, since: s.booksLockedAt, landedSince };
}

export function isLocked(date: Date, lockedThrough: Date | null): boolean {
  if (lockedThrough === null) return false;
  // An unreadable date is locked rather than let through (A1-19).
  if (!Number.isFinite(date.getTime())) return true;
  return date.getTime() <= lockedThrough.getTime();
}

export function lockedMessage(lockedThrough: Date): string {
  return `The books are closed through ${formatDate(lockedThrough)}. Reopen them on the Year-end page to change this.`;
}

/**
 * For server actions: the refusal to return when any of `dates` falls in the
 * closed period, else null. One settings read however many dates. Takes a
 * TenantDb so the check can sit inside the $tx that does the write.
 */
export async function lockError(db: TenantDb, ...dates: Date[]): Promise<string | null> {
  const lockedThrough = await booksLockedThrough(db);
  if (!lockedThrough) return null;
  return dates.some((d) => isLocked(d, lockedThrough)) ? lockedMessage(lockedThrough) : null;
}

/**
 * Reopens the books entirely with null: every reclassification is folded back
 * into its line in the same transaction (lib/reclassify.ts) — corrections
 * exist only for closed lines. Throws when it can't; an action or a tool
 * calls reopenBooks, which answers with a Result.
 *
 * With a date it sets the lock to the end of that day and nothing more: no
 * "yesterday at the latest", no "forward only", no carried count of late
 * postings. That is for the test suites, which need books closed through a
 * day of their choosing. Nothing a person or an assistant can reach may close
 * the books with it: closeBooks is the close.
 */
export async function setBooksLock(db: WorkspaceDb, date: Date | null): Promise<void> {
  if (date) {
    await updateWorkspaceSettings(db, { booksLockedThrough: endOfDay(date), booksLockedAt: new Date(), booksLandedCarried: 0 });
    return;
  }
  // Thirty seconds: the fold writes for every corrected line, and five was
  // not enough for a company with many.
  await db.$tx(
    async (tx) => {
      // Before the settings row, which every edit reads: see lockReclassifications.
      await lockReclassifications(tx);
      await tx.workspaceSettings.updateMany({ data: { booksLockedThrough: null, booksLockedAt: null, booksLandedCarried: 0 } });
      await foldReclassifications(tx);
    },
    { timeout: 30_000 }
  );
}

/** setBooksLock(null) for an action or a tool: a failure comes back as a result, in words a person can be shown (lib/result.ts). */
export async function reopenBooks(db: WorkspaceDb): Promise<Result> {
  try {
    await setBooksLock(db, null);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * setBooksLock with the rule a person's close obeys: strictly before today.
 * Corrections to the closed period are entries dated today — a reclassify,
 * or a reversal of what didn't happen — which a lock through today would
 * refuse (M6). The caller has checked that the role may (lib/roles.ts).
 */
export async function closeBooks(db: WorkspaceDb, date: Date): Promise<Result> {
  if (!Number.isFinite(date.getTime())) return { ok: false, error: "That isn't a date." };
  try {
    if (date.getTime() >= (await companyToday(db)).getTime()) {
      return { ok: false, error: "The books can be closed through yesterday at the latest — today stays open for corrections." };
    }
    const current = await closing(db, endOfDay(date));
    if (current) {
      return { ok: false, error: `Already closed through ${formatDate(current)}. Pick a later day, or reopen the books first.` };
    }
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Moves the close to `through`; returns the date it already stood at when that
 * is as late or later, else null.
 *
 * Closing moves the date forward only — next year's close extends the
 * filed one (S48). Moving it back opens filed numbers: that is a reopen.
 * Read and written under the row's lock: two closes at once each read the
 * old date, and the earlier one, landing last, moved the close back
 * (R-L45). FOR UPDATE also waits for the edits that read it FOR SHARE.
 * Extending starts the count of late postings again from now; the old
 * close's count is carried, or what moved last year's filed numbers would
 * drop off the Year-end page with the new close.
 */
async function closing(db: WorkspaceDb, through: Date): Promise<Date | null> {
  await ensureWorkspaceSettings(db);
  return db.$tx(async (tx) => {
    const rows = await tx.$queryRaw<LockRow[]>`
      SELECT "booksLockedThrough", "booksLockedAt", "booksLandedCarried" FROM "WorkspaceSettings" WHERE "WorkspaceSettings"."workspaceId" = current_workspace_id() FOR UPDATE`;
    const row = rows[0];
    const was = row?.booksLockedThrough ?? null;
    if (was && through.getTime() <= was.getTime()) return was;
    const carried = row && was ? row.booksLandedCarried + (await landedAfter(tx, was, row.booksLockedAt)) : 0;
    await tx.workspaceSettings.updateMany({
      data: { booksLockedThrough: through, booksLockedAt: new Date(), booksLandedCarried: carried },
    });
    return null;
  });
}
