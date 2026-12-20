import type { WorkspaceDb } from "@/lib/db";
import { NORMAL_BALANCE } from "@/lib/accounts";
import { decodeStatement, parseCsv } from "@/lib/csvImport";
import { createJournalEntry } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { manualDateError } from "@/lib/manual";
import { readGnucash } from "@/lib/gnucash";
import { looksLikeIif, readIif } from "@/lib/iif";
import { planQboImport, qboReferences, readQboAccountList, readQboJournal, accountKey, type PlannedAccount, type QboAccount, type QboJournal } from "@/lib/quickbooks";
import { fail, Refused } from "@/lib/result";
import { withSyncLock } from "@/lib/syncWorkspace";
import { readWave } from "@/lib/wave";
import { readXeroChart, readXeroJournal } from "@/lib/xero";
import { looksLikeXlsx, NotASpreadsheet, readXlsx } from "@/lib/xlsx";

// Writes a move from another ledger into the books: the accounts its
// transactions need, then every transaction as a journal entry with the old
// books' own lines. From QuickBooks Online or Desktop it is the Journal report
// and an account list (lib/quickbooks.ts, lib/iif.ts); from Xero, the same two
// (lib/xero.ts); from GnuCash, the book file itself (lib/gnucash.ts); from Wave,
// its data export (lib/wave.ts). All are planned the same way
// (lib/quickbooks.ts → planQboImport). No bank feed row stands behind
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
/** Far more than any report here has; a row of nothing but commas has millions. */
const MAX_CSV_COLUMNS = 1000;

export type QboFile = { name: string; bytes: Uint8Array };

function rowsOf(file: QboFile): string[][] {
  if (looksLikeXlsx(file.bytes)) {
    try {
      return readXlsx(file.bytes, MAX_SHEET_ROWS);
    } catch (e) {
      if (e instanceof NotASpreadsheet) throw new Refused(`${file.name} couldn't be read as an Excel file. Export it again, or as CSV.`);
      throw e;
    }
  }
  if (/\.xls$/i.test(file.name)) throw new Refused(`${file.name} is an old-format .xls file. Open it and save it as .xlsx or CSV.`);
  return parseCsv(decodeStatement(file.bytes), MAX_SHEET_ROWS, MAX_CSV_COLUMNS);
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

/** A ledger as read from its files, whatever it came from. */
type Ledger = { ok: true; journal: Extract<QboJournal, { ok: true }>; accounts: QboAccount[]; unknownTypes: string[] } | { ok: false; error: string; problems?: string[] };
/** What differs in what a person is told, by where the books came from. */
type Words = {
  /** "The Journal" or "The book". */
  ledger: string;
  tooLong: string;
  future: string;
  /** For an account the transactions use and no list says the kind of. */
  untyped?: string;
};
const QUICKBOOKS: Words = {
  ledger: "The Journal",
  tooLong: "Export it a year at a time and import each; they can overlap.",
  future: "Set the report's period to end today and export it again; import the later days once they come.",
};
const GNUCASH: Words = {
  ledger: "The book",
  tooLong: "A book that long can't be imported yet.",
  future: "Remove or re-date the later ones in GnuCash (a post-dated check, say), save, and import again.",
  untyped: "This book has accounts of a type this version doesn't know, so there is no telling what kind they are. Add each on the Chart of accounts under the same name first, then import again.",
};

const WAVE: Words = {
  ledger: "The Wave export",
  tooLong: "An export that long can't be imported yet.",
  future: "Remove or re-date the later ones in Wave, ask for a fresh export, and import that.",
  untyped: "This export has accounts of a type this version doesn't know, so there is no telling what kind they are. Add each on the Chart of accounts under the same name first, then import again.",
};
const XERO: Words = {
  ledger: "The Journal Report",
  tooLong: "Export it a year at a time and import each; they can overlap.",
  future: "Set the report's dates to end today and export it again; import the later days once they come.",
  untyped: "These accounts in the Journal Report aren't in the chart of accounts, or are of a type this version doesn't know, so there is no telling what kind they are. Export the chart of accounts from the same Xero organisation and add it. One Xero has archived may be left off it: add it on the Chart of accounts here under the same name first.",
};

/**
 * QuickBooks' two files as a ledger. Either may be QuickBooks Desktop's .iif:
 * its chart of accounts in place of the Account List, and, from a program
 * that writes transactions as IIF, the transactions too.
 */
function readQuickbooks(files: QboFiles): Ledger {
  const iifOf = (file: QboFile) => {
    if (looksLikeXlsx(file.bytes)) return null;
    const text = decodeStatement(file.bytes);
    return looksLikeIif(text) ? readIif(text) : null;
  };
  const journalIif = iifOf(files.journal);
  if (journalIif && !journalIif.journal) {
    return { ok: false, error: `${files.journal.name} is a list from QuickBooks Desktop, with no transactions in it: Desktop doesn't export those as IIF. Open Reports, Accountant & Taxes, Journal, set the dates to All, and export it to Excel or CSV. This file goes in the second box.` };
  }
  const journal = journalIif ? journalIif.journal! : readQboJournal(rowsOf(files.journal));
  if (!journal.ok) return journal;
  if (!files.accounts) return { ok: true, journal, accounts: journalIif?.accounts ?? [], unknownTypes: journalIif?.unknownTypes ?? [] };
  const listIif = iifOf(files.accounts);
  if (listIif) {
    if (listIif.accounts.length === 0 && listIif.unknownTypes.length === 0) {
      return { ok: false, error: `${files.accounts.name} has no chart of accounts in it. In QuickBooks Desktop choose File, Utilities, Export, Lists to IIF Files, and tick Chart of Accounts.` };
    }
    return { ok: true, journal, accounts: listIif.accounts, unknownTypes: listIif.unknownTypes };
  }
  const list = readQboAccountList(rowsOf(files.accounts));
  return list.ok ? { ok: true, journal, accounts: list.accounts, unknownTypes: list.unknownTypes } : list;
}

/**
 * Previews (`write: false`) or writes a move from QuickBooks Online. The
 * Account List may be left out when every account the new entries book to is
 * already on the chart by name. Safe to run again: an entry already imported
 * is skipped by its reference, so a second, longer Journal adds only what is
 * new. A write holds the company's sync lease, as a statement import does
 * (lib/csvImport.ts): one that outlasts the request carries on in the
 * background, and a second press beside it wrote the same entries at once.
 */
export function importQuickbooks(db: WorkspaceDb, files: QboFiles, write: boolean): Promise<QboImportResult> {
  return importLedger(db, () => readQuickbooks(files), QUICKBOOKS, write);
}

/** The same from a GnuCash book: one file holds the accounts and the transactions. */
export function importGnucash(db: WorkspaceDb, book: QboFile, write: boolean): Promise<QboImportResult> {
  return importLedger(db, () => readGnucash(book.bytes), GNUCASH, write);
}

/** The same from Wave's data export: the .zip it emails, or the accounting.csv in it. */
export function importWave(db: WorkspaceDb, file: QboFile, write: boolean): Promise<QboImportResult> {
  return importLedger(db, () => readWave(file.bytes, MAX_SHEET_ROWS), WAVE, write);
}

/** The same from Xero: its Journal Report, and its chart of accounts unless every account is already here. */
export function importXero(db: WorkspaceDb, files: QboFiles, write: boolean): Promise<QboImportResult> {
  return importLedger(
    db,
    () => {
      const journal = readXeroJournal(rowsOf(files.journal));
      if (!journal.ok) return journal;
      if (!files.accounts) return { ok: true, journal, accounts: [], unknownTypes: [] };
      const chart = readXeroChart(rowsOf(files.accounts));
      return chart.ok ? { ok: true, journal, accounts: chart.accounts, unknownTypes: chart.unknownTypes } : chart;
    },
    XERO,
    write
  );
}

async function importLedger(db: WorkspaceDb, read: () => Ledger, words: Words, write: boolean): Promise<QboImportResult> {
  if (!write) return importNow(db, read, words, false);
  try {
    const locked = await withSyncLock(db, () => importNow(db, read, words, true));
    return locked.busy ? { ok: false, error: "A sync or another import is running for this company. Try again in a minute." } : locked.value;
  } catch (e) {
    return fail(e);
  }
}

async function importNow(db: WorkspaceDb, read: () => Ledger, words: Words, write: boolean): Promise<QboImportResult> {
  try {
    const list = read();
    if (!list.ok) return list;
    const { journal } = list;
    const lines = journal.entries.reduce((n, e) => n + e.lines.length, 0);
    if (lines > MAX_LINES) {
      return { ok: false, error: `${words.ledger} has ${lines.toLocaleString("en-US")} lines, more than one import takes. ${words.tooLong}` };
    }
    const dates = journal.entries.map((e) => e.date.getTime());
    const first = new Date(Math.min(...dates));
    const last = new Date(Math.max(...dates));
    const runs = `${words.ledger} runs ${first.toISOString().slice(0, 10)} to ${last.toISOString().slice(0, 10)}`;
    const early = manualDateError(first);
    if (early) return { ok: false, error: `${runs}. ${early}` };
    // All Dates takes in a bill or a check dated ahead. A hand entry's "add it on the day it happens" is no help for a file: say what to export.
    if (manualDateError(last)) {
      return { ok: false, error: `${runs}, and nothing dated in the future can be imported. ${words.future}` };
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
    const plan = planQboImport(freshAt.map((i) => journal.entries[i]), list.accounts, existing, freshAt.map((i) => references[i]), words.untyped);
    if (!plan.ok) {
      // A type this version doesn't know is the likeliest reason an account went untyped.
      return list.unknownTypes.length ? { ...plan, error: `${plan.error} (Types this version doesn't know: ${list.unknownTypes.join(", ")}.)` } : plan;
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
                memo: (what || "Imported").slice(0, 200),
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
