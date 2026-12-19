import type { WorkspaceDb } from "@/lib/db";
import { NORMAL_BALANCE } from "@/lib/accounts";
import { decodeStatement, parseCsv } from "@/lib/csvImport";
import { createJournalEntry } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { manualDateError } from "@/lib/manual";
import { planQboImport, qboReferences, readQboAccountList, readQboJournal, accountKey, type PlannedAccount } from "@/lib/quickbooks";
import { fail, Refused } from "@/lib/result";
import { withSyncLock } from "@/lib/syncWorkspace";
import { looksLikeXlsx, NotASpreadsheet, readXlsx } from "@/lib/xlsx";

// Writes a move from QuickBooks Online into the books (lib/quickbooks.ts reads
// and plans it): the accounts the Journal needs, then every transaction as a
// journal entry with QuickBooks' own lines. No bank feed row stands behind
// them — they are the history as the old books had it, receivables and
// payables included — so connect a bank from the day after the Journal ends.

/** A file's ceiling: a decade of a small business's Journal is a few MB as .xlsx, more as CSV. */
export const MAX_QBO_FILE_BYTES = 20 * 1024 * 1024;
/** Past this many journal lines, a year at a time: each entry is a write. */
const MAX_LINES = 60_000;
/** Entries written per database transaction: a failure loses one batch, and importing again resumes. */
const BATCH = 100;
/** Longer than Prisma's 2 s / 5 s defaults, as a chunk of feed rows has (lib/feedBooking.ts): a batch is hundreds of statements, and the database may be waking. */
const WRITE_WAIT = { maxWait: 10_000, timeout: 30_000 };
const MAX_SHEET_ROWS = 400_000;

export type QboFile = { name: string; bytes: Uint8Array };

function rowsOf(file: QboFile): string[][] {
  if (looksLikeXlsx(file.bytes)) {
    try {
      return readXlsx(file.bytes, MAX_SHEET_ROWS);
    } catch (e) {
      if (e instanceof NotASpreadsheet) throw new Refused(`${file.name} couldn't be read as an Excel file. Export it from QuickBooks again, or as CSV.`);
      throw e;
    }
  }
  if (/\.xls$/i.test(file.name)) throw new Refused(`${file.name} is an old-format .xls file. Open it and save it as .xlsx or CSV.`);
  return parseCsv(decodeStatement(file.bytes), MAX_SHEET_ROWS);
}

export type QboImportSummary = {
  ok: true;
  /** False for a preview: nothing was written. */
  imported: boolean;
  entries: number;
  lines: number;
  /** Entries a previous import already brought in. */
  alreadyThere: number;
  from: string;
  to: string;
  totalCents: number;
  newAccounts: Array<{ code: string; name: string; type: string }>;
  matchedAccounts: number;
  /** QuickBooks account types this version doesn't know, when the Journal didn't need them. */
  unknownTypes: string[];
};
export type QboImportResult =
  | QboImportSummary
  /** `partial`: a write that stopped partway, and what had landed by then — in the books, so the pages must show it. */
  | { ok: false; error: string; problems?: string[]; partial?: { entries: number; accounts: number } };

type QboFiles = { journal: QboFile; accounts: QboFile | null };

/**
 * Previews (`write: false`) or writes a move from QuickBooks Online. The
 * Account List may be left out when every account the new entries book to is
 * already on the chart by name. Safe to run again: an entry already imported
 * is skipped by its reference, so a second, longer Journal adds only what is
 * new. A write holds the company's sync lease, as a statement import does
 * (lib/csvImport.ts): one that outlasts the request carries on in the
 * background, and a second press beside it wrote the same entries at once.
 */
export async function importQuickbooks(db: WorkspaceDb, files: QboFiles, write: boolean): Promise<QboImportResult> {
  if (!write) return importNow(db, files, false);
  try {
    const locked = await withSyncLock(db, () => importNow(db, files, true));
    return locked.busy ? { ok: false, error: "A sync or another import is running for this company. Try again in a minute." } : locked.value;
  } catch (e) {
    return fail(e);
  }
}

async function importNow(db: WorkspaceDb, files: QboFiles, write: boolean): Promise<QboImportResult> {
  try {
    const journal = readQboJournal(rowsOf(files.journal));
    if (!journal.ok) return journal;
    const list = files.accounts ? readQboAccountList(rowsOf(files.accounts)) : { ok: true as const, accounts: [], unknownTypes: [] };
    if (!list.ok) return list;
    const lines = journal.entries.reduce((n, e) => n + e.lines.length, 0);
    if (lines > MAX_LINES) {
      return { ok: false, error: `That Journal has ${lines.toLocaleString("en-US")} lines, more than one import takes. Export it a year at a time and import each; they can overlap.` };
    }
    const dates = journal.entries.map((e) => e.date.getTime());
    const first = new Date(Math.min(...dates));
    const last = new Date(Math.max(...dates));
    const runs = `The Journal runs ${first.toISOString().slice(0, 10)} to ${last.toISOString().slice(0, 10)}`;
    const early = manualDateError(first);
    if (early) return { ok: false, error: `${runs}. ${early}` };
    // All Dates takes in a bill or a check dated ahead. A hand entry's "add it on the day it happens" is no help for a file: say what to export.
    if (manualDateError(last)) {
      return { ok: false, error: `${runs}, and nothing dated in the future can be imported. Set the report's period to end today and export it again; import the later days once they come.` };
    }
    const references = qboReferences(journal.entries);
    const there = new Set<string>();
    for (let i = 0; i < references.length; i += 5000) {
      const found = await db.journalEntry.findMany({ where: { clientReference: { in: references.slice(i, i + 5000) } }, select: { clientReference: true } });
      for (const f of found) if (f.clientReference) there.add(f.clientReference);
    }
    // Only what is new is planned and held to the close: a longer Journal
    // whose first years are already in, and since closed, adds the rest; and
    // an account renamed or archived since its entries came in is not made again.
    const freshAt = references.flatMap((r, i) => (there.has(r) ? [] : [i]));
    const firstFresh = freshAt.reduce<Date | null>((d, i) => (d && d <= journal.entries[i].date ? d : journal.entries[i].date), null);
    const locked = firstFresh ? await lockError(db, firstFresh) : null;
    if (locked) return { ok: false, error: locked };

    const existing = await db.account.findMany({ select: { id: true, code: true, name: true, type: true, isArchived: true, currency: true } });
    const plan = planQboImport(freshAt.map((i) => journal.entries[i]), list.accounts, existing, freshAt.map((i) => references[i]));
    if (!plan.ok) {
      // A type this version doesn't know is the likeliest reason an account went untyped.
      return list.unknownTypes.length ? { ...plan, error: `${plan.error} (The Account List has types this version doesn't know: ${list.unknownTypes.join(", ")}.)` } : plan;
    }
    const fresh = plan.entries;
    const creating = plan.accounts.filter((a): a is Extract<PlannedAccount, { use: null }> => a.use === null);
    const summary: QboImportSummary = {
      ok: true,
      imported: write,
      entries: fresh.length,
      lines: fresh.reduce((n, e) => n + e.lines.length, 0),
      alreadyThere: there.size,
      from: first.toISOString().slice(0, 10),
      to: last.toISOString().slice(0, 10),
      totalCents: journal.totalCents,
      newAccounts: creating.map((a) => ({ code: a.code, name: a.name, type: a.type })),
      matchedAccounts: plan.accounts.length - creating.length,
      unknownTypes: list.unknownTypes,
    };
    if (!write || !firstFresh) return summary;

    // Each step commits on its own, so a failure after the first leaves what
    // had landed in the books: it is said, not reported as nothing saved.
    let accountsMade = 0;
    let landed = 0;
    try {
      // The accounts first, on their own: a code taken since the plan was made refuses the import before any entry lands.
      await db.$tx(async (tx) => {
        const { count } = await tx.account.createMany({
          data: creating.map((a) => ({ code: a.code, name: a.name, type: a.type, normalBalance: NORMAL_BALANCE[a.type], isCash: a.isCash, description: a.description })),
          skipDuplicates: true,
        });
        if (count !== creating.length) throw new Refused("The chart of accounts changed while this was being imported. Nothing was imported; try again.");
      }, WRITE_WAIT);
      accountsMade = creating.length;
      const made = await db.account.findMany({ where: { code: { in: creating.map((a) => a.code) } }, select: { id: true, code: true } });
      const idByCode = new Map(made.map((a) => [a.code, a.id]));
      const accountId = new Map(plan.accounts.map((a) => [accountKey(a.qboName), a.use ?? idByCode.get(a.code)!]));

      for (let i = 0; i < fresh.length; i += BATCH) {
        const batch = fresh.slice(i, i + BATCH);
        await db.$tx(async (tx) => {
          // Closed while this ran: the rest stays out, and says so.
          const nowLocked = await lockError(tx, firstFresh);
          if (nowLocked) throw new Refused(nowLocked);
          for (const e of batch) {
            const what = [e.type, e.num ? `#${e.num}` : "", e.name].filter(Boolean).join(" ");
            await createJournalEntry(
              {
                date: e.date,
                memo: (what || "QuickBooks").slice(0, 200),
                clientReference: e.reference,
                lines: e.lines.map((l) => ({ accountId: accountId.get(accountKey(l.account))!, debitCents: l.debitCents, creditCents: l.creditCents, memo: l.memo ? l.memo.slice(0, 200) : null })),
              },
              tx
            );
          }
        }, WRITE_WAIT);
        landed += batch.length;
      }
    } catch (e) {
      if (accountsMade === 0 && landed === 0) throw e;
      if (!(e instanceof Refused)) console.error("[quickbooks]", e);
      const got = [
        accountsMade ? `${accountsMade} ${accountsMade === 1 ? "account was" : "accounts were"} added` : "",
        `${landed.toLocaleString("en-US")} of ${fresh.length.toLocaleString("en-US")} entries were imported`,
      ].filter(Boolean).join(" and ");
      return {
        ok: false,
        error: `${e instanceof Refused ? e.message : "The import stopped partway."} ${got} before it stopped. Import the same files again to bring in the rest.`,
        partial: { entries: landed, accounts: accountsMade },
      };
    }
    return summary;
  } catch (e) {
    return fail(e);
  }
}
