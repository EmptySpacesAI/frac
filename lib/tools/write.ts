import { fileBytes } from "@/lib/fileLimit";
import type { WorkspaceDb } from "@/lib/db";
import { NORMAL_BALANCE } from "@/lib/accounts";
import { decodeStatement, parseCsv } from "@/lib/csvImport";
import { containsPhrase } from "@/lib/categorize/normalize";
import { companyToday } from "@/lib/companyClock";
import { createJournalEntry } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { manualDateError } from "@/lib/manual";
import { addDays, toInputDate } from "@/lib/period";
import { fail, Refused } from "@/lib/result";
import { withSyncLock } from "@/lib/syncWorkspace";
import { accountsFor, clearingAccountOf, LINE, type SlotAccount } from "@/lib/tools/accounts";
import type { ToolDef } from "@/lib/tools/formats";
import { readPayrollFile } from "@/lib/tools/payroll";
import { MAX_COLUMNS } from "@/lib/tools/payrollJournal";
import { findHeadings, MAX_TOOL_ROWS, readSalesFile, toolPrefix, type Choices, type PlannedEntry, type Slot, type ToolFile } from "@/lib/tools/read";
import { Dates1904, DATES_1904, looksLikeXlsx, NotASpreadsheet, readXlsx, zipEntries } from "@/lib/xlsx";

// Books a tool's export as journal entries, one a sale (lib/tools/read.ts) or
// one a payroll (lib/tools/payroll.ts), against the tool's own clearing account. They are entries, not bank
// rows: the bank's side is the payout or the withdrawal, which the bank's
// feed or statement brings, and which belongs on the same clearing account (lib/tools/deposits.ts).

export const MAX_TOOL_FILE_BYTES = fileBytes(10);
/** Entries written per database transaction, as a ledger import has (lib/quickbooksImport.ts). */
const BATCH = 100;
const REMOVE_BATCH = 1000;
const WRITE_WAIT = { maxWait: 10_000, timeout: 30_000 };
/** Room above the row limit for a title and a glossary over the headings. */
const READ_ROWS = MAX_TOOL_ROWS + 100;
/** Room past the last heading for cells pushed out of line, which are named rather than lost. A file can't make a row of millions. */
const READ_COLUMNS = MAX_COLUMNS + 20;

type ToolImportInput = { name: string; bytes: Uint8Array; choices?: Choices; intoId?: string | null };

export type ToolPreview = Omit<ToolFile, "entries"> & {
  imported: boolean;
  /** Entries this import would book, or did. */
  entries: number;
  alreadyThere: number;
  from: string | null;
  to: string | null;
  /** What each account gets, debits positive. */
  accounts: Array<{ slot: Slot; code: string; name: string; isNew: boolean; cents: number }>;
};
export type ToolImportResult = ToolPreview | { ok: false; error: string; partial?: { entries: number } };

/** A file's rows, CSV or Excel. Cut off at the limit, the last payroll or day in it would be half there, so a longer one is refused. */
export function toolRows(tool: ToolDef, file: { name: string; bytes: Uint8Array }): string[][] {
  const { rows, most } = rowsOf(tool, file);
  if (rows.length > most || rows.filter((r) => r.some((c) => c.trim() !== "")).length > READ_ROWS) {
    throw new Refused(`That file has more than ${MAX_TOOL_ROWS.toLocaleString("en-US")} rows. Export a shorter period at a time and import each; they can overlap.`);
  }
  return rows;
}

/**
 * The rows, and the most of them that were read: one more says the file is
 * longer. A text file's blank rows are kept, as a sheet's are, so the row a
 * problem names is the row a spreadsheet shows; it gets room for one between
 * every two rows (a file saved with doubled line ends).
 */
function rowsOf(tool: ToolDef, file: { name: string; bytes: Uint8Array }): { rows: string[][]; most: number } {
  if (looksLikeXlsx(file.bytes)) {
    try {
      const rows = readXlsx(file.bytes, READ_ROWS + 1, READ_COLUMNS);
      // A sheet's row ends at its last filled cell. Brought up to the headings' width, an empty last column isn't a row out of line.
      const width = rows[findHeadings(tool, rows)]?.length ?? 0;
      return { rows: rows.map((r) => (r.length < width ? [...r, ...Array<string>(width - r.length).fill("")] : r)), most: READ_ROWS };
    } catch (e) {
      if (e instanceof Dates1904) throw new Refused(`${file.name} ${DATES_1904}`);
      if (e instanceof NotASpreadsheet) throw new Refused(`${file.name} couldn't be read as an Excel file. Export it again, or as CSV.`);
      throw e;
    }
  }
  if (/\.(xls|pdf|zip|numbers)$/i.test(file.name)) throw new Refused(`${file.name} is a .${file.name.split(".").pop()!.toLowerCase()} file. Export it as CSV or .xlsx.`);
  const text = decodeStatement(file.bytes);
  // Tab-separated exports are read as they are: no field of theirs is quoted
  // around a tab. Told by the tabs alone, as their amounts and dates have commas.
  const most = 2 * READ_ROWS;
  const top = text.slice(0, 20_000).split(/\r\n|\r|\n/).filter((l) => l.trim() !== "").slice(0, 40);
  if (top.filter((l) => l.includes("\t")).length > top.length / 2) {
    const rows = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/, most + 2).map((l) => (l.trim() === "" ? [] : l.split("\t", READ_COLUMNS)));
    // The file's last line end is not a row.
    while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();
    return { rows, most };
  }
  return { rows: parseCsv(text, most, READ_COLUMNS, true), most };
}

/** Previews (`write: false`) or books one export. Safe to run again, and with files that overlap: a row already imported is skipped. */
export async function importToolFile(db: WorkspaceDb, tool: ToolDef, input: ToolImportInput, write: boolean): Promise<ToolImportResult> {
  try {
    if (!write) return await importNow(db, tool, input, false);
    const locked = await withSyncLock(db, () => importNow(db, tool, input, true));
    return locked.busy ? { ok: false, error: "A sync or another import is running for this company. Try again in a minute." } : locked.value;
  } catch (e) {
    return fail(e);
  }
}

const isoDay = toInputDate;

async function importNow(db: WorkspaceDb, tool: ToolDef, input: ToolImportInput, write: boolean): Promise<ToolImportResult> {
  const payroll = tool.kind === "payroll";
  const file = (payroll ? readPayrollFile : readSalesFile)(tool, toolRows(tool, input), input.choices);
  if (!file.ok) return file;
  const { entries: planned, ...shown } = file;
  const days = planned.map((e) => e.date.getTime());
  const first = days.length ? new Date(days.reduce((a, b) => Math.min(a, b))) : null;
  const last = days.length ? new Date(days.reduce((a, b) => Math.max(a, b))) : null;
  const problems = [...file.problems];
  if (looksLikeXlsx(input.bytes) && [...zipEntries(input.bytes).keys()].filter((n) => /^xl\/worksheets\/[^/]+\.xml$/i.test(n)).length > 1) {
    shown.notes = [...shown.notes, "This workbook has more than one sheet, and only the first is read. If the others have rows too, save each as a file of its own and import them all."];
  }
  const today = await companyToday(db);
  for (const d of [first, last]) {
    const wrong = d && manualDateError(d, today);
    if (wrong && d) problems.push(`The file runs to ${isoDay(d)}. ${wrong}`);
  }

  const { fresh, alreadyThere, changed, booked, otherwise } = first && last ? await sortOut(db, tool, planned, first, last) : { fresh: [], alreadyThere: 0, changed: [], booked: [], otherwise: [] };
  if (otherwise.length) {
    const days = otherwise.map(isoDay).sort();
    problems.push(
      `${payroll ? "Payroll" : "Sales"} from ${tool.name} between ${days[0]} and ${days[days.length - 1]} were imported before from another report, or with another date or number column picked. Importing this file too would count them twice. Remove what was imported for those days below, or export only the days after.`
    );
  }
  if (changed.length) {
    const days = changed.map((c) => isoDay(c.date)).sort();
    // The days to clear are the booked ones': a refund's can have moved since.
    const clear = booked.map(isoDay).sort();
    const range = `from ${clear[0]} to ${clear[clear.length - 1]}`;
    const named = `${[...new Set(days)].slice(0, 6).join(", ")}${new Set(days).size > 6 ? "…" : ""}`;
    problems.push(
      payroll
        ? `A payroll was imported before with other figures (${named}): it was corrected since, or this is a second one for the same day. Importing it again would count it twice. Remove what was imported ${range} below, then import one file with every payroll of those days in it.`
        : `${changed.length === 1 ? "One sale was" : `${changed.length.toLocaleString("en-US")} sales were`} imported before with other figures (${named}): a tip, a refund, a fee or the date has changed since, another choice was made on this screen, or this file leaves some of that day's rows out. Importing them again would count them twice. Remove what was imported ${range} below, then import this file. If one of them is a second payment of the same amount under the same number, import one file that covers both days instead.`
    );
  }
  const firstFresh = fresh.reduce<Date | null>((d, e) => (d && d <= e.date ? d : e.date), null);
  const locked = firstFresh ? await lockError(db, firstFresh) : null;
  if (locked) problems.push(locked);

  const slots = [...new Set(fresh.flatMap((e) => Object.keys(e.amounts) as Slot[]))];
  const found = await accountsFor(db, tool, slots, input.intoId);
  if (!found.ok) return found;
  const totals = new Map<Slot, number>();
  for (const e of fresh) for (const [slot, cents] of Object.entries(e.amounts) as Array<[Slot, number]>) totals.set(slot, (totals.get(slot) ?? 0) + cents);

  const preview: ToolPreview = {
    ...shown,
    problems,
    imported: false,
    entries: fresh.length,
    alreadyThere,
    from: first && isoDay(first),
    to: last && isoDay(last),
    // One that comes to nothing over the file is only worth a line if it would be added.
    accounts: ORDER.filter((s) => totals.get(s) || (totals.has(s) && found.accounts.get(s)!.id === null)).map((slot) => {
      const a = found.accounts.get(slot)!;
      return { slot, code: a.code, name: a.name, isNew: a.id === null, cents: totals.get(slot)! };
    }),
  };
  if (!write) return preview;
  if (problems.length) return { ok: false, error: problems[0] };
  if (!firstFresh) return { ...preview, imported: true };
  return book(db, tool, fresh, firstFresh, found.accounts, preview);
}

const ORDER: Slot[] = [
  "sales", "shipping", "returns", "tax", "tips", "gift", "fees", "cash",
  "wages", "tipsPaid", "reimbursed", "employerTaxes", "benefits", "taxesOwed", "deductionsOwed",
  "clearing",
];
/** How far from its old day a row with the same number and figures is still taken for the same one. */
const MOVED_DAYS = 31;

/**
 * Which planned entries are new, which are in the books already, which are
 * there with other figures, and the days that were imported from a file read
 * by other columns (`otherwise`), where none of that can be told.
 */
async function sortOut(db: WorkspaceDb, tool: ToolDef, planned: PlannedEntry[], first: Date, last: Date) {
  // A month either side of the file's days too, for the rows whose day has
  // moved (below): an invoice paid Jan 30, corrected to Feb 3 and exported for
  // February alone has its first booking outside the file's own days.
  const around = await db.journalEntry.findMany({
    where: { clientReference: { startsWith: toolPrefix(tool.id) }, date: { gte: addDays(first, -MOVED_DAYS), lte: addDays(last, MOVED_DAYS) } },
    select: { clientReference: true, date: true, reversedBy: { select: { id: true } } },
  });
  const booked = around.filter((e) => e.date >= first && e.date <= last);
  const there = new Set(booked.map((e) => e.clientReference!));
  const inFile = new Set(planned.map((e) => e.reference));
  // One reversed since counts for nothing: its row, with other figures now, is new.
  const standing = booked.filter((e) => !e.reversedBy);
  // "tool:<id>:<read by>", then the row it is.
  const start = (ref: string, parts: number) => ref.split(":").slice(0, parts).join(":");
  const readBy = new Set(planned.map((e) => start(e.reference, 3)));
  const otherwise = standing.filter((e) => !readBy.has(start(e.clientReference!, 3))).map((e) => e.date);
  // A row that is in the books and no longer in the file as it was: its key,
  // if this file has that row too, is a sale whose figures changed. Two rows
  // can share a key (a sale and its refund, the same order and day), so a key
  // whose booked rows are all still here is only another row of it.
  const stale = new Map<string, Date[]>();
  for (const e of standing) {
    if (inFile.has(e.clientReference!)) continue;
    const key = start(e.clientReference!, 4);
    stale.set(key, [...(stale.get(key) ?? []), e.date]);
  }
  const absent = planned.filter((e) => !there.has(e.reference));
  // The same number and the same figures, within a month of where this file has
  // it and gone from there: an invoice whose paid date was corrected, or sales
  // exported in another time zone. Told by figures too, as a sale and its refund
  // share a number. Outside the file's days nothing says a row is gone from
  // there, so one of the same number and figures is taken as this one, moved.
  const moved = new Map<string, Date>();
  /** The days each such row is booked on now, by its key. */
  const bookedOn = new Map<string, Date[]>();
  for (const e of around) {
    const ref = e.clientReference!;
    if (e.reversedBy || inFile.has(ref)) continue;
    moved.set(`${start(ref, 4)}:${ref.split(":")[4]}`, e.date);
    bookedOn.set(start(ref, 4), [...(bookedOn.get(start(ref, 4)) ?? []), e.date]);
  }
  const days = new Set([...moved.values()].map((d) => d.getTime()));
  const staleKey = (e: PlannedEntry): string | undefined => {
    if (stale.has(e.rowKey)) return e.rowKey;
    for (let n = -MOVED_DAYS; e.keyOn && n <= MOVED_DAYS; n++) {
      const day = addDays(e.date, n);
      if (!days.has(day.getTime())) continue;
      const key = e.keyOn(day);
      if (moved.has(`${key}:${e.reference.split(":")[4]}`)) return key;
    }
    return undefined;
  };
  const was = new Map(absent.map((e) => [e, staleKey(e)]));
  const changed = absent.filter((e) => was.get(e));
  return {
    alreadyThere: planned.length - absent.length,
    changed,
    /** The days those are booked on now. */
    booked: [...new Set(changed.map((e) => was.get(e)!))].flatMap((k) => bookedOn.get(k) ?? []),
    fresh: absent.filter((e) => !was.get(e)),
    otherwise,
  };
}

async function book(
  db: WorkspaceDb,
  tool: ToolDef,
  fresh: PlannedEntry[],
  firstFresh: Date,
  accounts: Map<Slot, SlotAccount>,
  preview: ToolPreview
): Promise<ToolImportResult> {
  // The accounts first, on their own: a code taken since refuses the import before any entry lands.
  const creating = [...new Map([...accounts.values()].filter((a) => a.id === null).map((a) => [a.code, a])).values()];
  if (creating.length) {
    await db.$tx(async (tx) => {
      const { count } = await tx.account.createMany({
        data: creating.map((a) => ({ code: a.code, name: a.name, type: a.type, normalBalance: NORMAL_BALANCE[a.type], description: a.description, taxLine: a.taxLine, isCash: a.slot === "cash" })),
        skipDuplicates: true,
      });
      if (count !== creating.length) throw new Refused("The chart of accounts changed while this was being imported. Nothing was imported; try again.");
    }, WRITE_WAIT);
  }
  const made = await db.account.findMany({ where: { code: { in: creating.map((a) => a.code) } }, select: { id: true, code: true } });
  const idOf = (slot: Slot) => {
    const a = accounts.get(slot)!;
    return a.id ?? made.find((m) => m.code === a.code)!.id;
  };
  let landed = 0;
  try {
    for (let i = 0; i < fresh.length; i += BATCH) {
      const batch = fresh.slice(i, i + BATCH);
      await db.$tx(async (tx) => {
        // Closed while this ran: the rest stays out, and says so.
        const locked = await lockError(tx, firstFresh);
        if (locked) throw new Refused(locked);
        for (const e of batch) {
          // Two slots can be one account (no shipping account of its own): one line.
          const byAccount = new Map<string, number>();
          const memos = new Map<string, string>();
          for (const [slot, cents] of Object.entries(e.amounts) as Array<[Slot, number]>) {
            const id = idOf(slot);
            byAccount.set(id, (byAccount.get(id) ?? 0) + cents);
            const memo = LINE[tool.kind][slot];
            if (memo && !memos.has(id)) memos.set(id, memo);
          }
          const lines = [...byAccount].filter(([, cents]) => cents !== 0);
          if (lines.length < 2) continue;
          await createJournalEntry(
            {
              date: e.date,
              memo: e.memo,
              clientReference: e.reference,
              lines: lines.map(([accountId, cents]) => ({ accountId, memo: memos.get(accountId), debitCents: Math.max(cents, 0), creditCents: Math.max(-cents, 0) })),
            },
            tx
          );
        }
      }, WRITE_WAIT);
      landed += batch.length;
    }
  } catch (e) {
    if (landed === 0) throw e;
    if (!(e instanceof Refused)) console.error("[tools]", e);
    return {
      ok: false,
      error: `${e instanceof Refused ? e.message : "The import stopped partway."} ${landed.toLocaleString("en-US")} of ${fresh.length.toLocaleString("en-US")} were imported from ${tool.name} before it stopped. Import the same file again to bring in the rest.`,
      partial: { entries: landed },
    };
  }
  return { ...preview, imported: true };
}

/**
 * Takes back what was imported from a tool between two days, so a file whose
 * figures have changed can be brought in again. Only entries an import made,
 * only outside the closed period, and not one that has been reversed since:
 * its reversal would be left standing alone. Stopped partway, it says how many
 * are gone (`partial`).
 */
export async function removeToolEntries(
  db: WorkspaceDb,
  tool: ToolDef,
  from: Date,
  to: Date
): Promise<{ ok: true; removed: number; reversed: number; forgot: number; kept: string[] } | { ok: false; error: string; partial?: { removed: number } }> {
  let removed = 0;
  try {
    const done = await withSyncLock(db, async () => {
      const where = { clientReference: { startsWith: toolPrefix(tool.id) }, date: { gte: from, lte: to } };
      const oldest = await db.journalEntry.findFirst({ where, orderBy: { date: "asc" }, select: { date: true } });
      if (!oldest) throw new Refused(`Nothing was imported from ${tool.name} between ${isoDay(from)} and ${isoDay(to)}.`);
      const clearing = await clearingAccountOf(db, tool);
      const owedMemos = [LINE[tool.kind].taxesOwed, LINE[tool.kind].deductionsOwed].filter((m) => m !== undefined);
      const owed = owedMemos.length
        ? (await db.journalLine.findMany({ where: { memo: { in: owedMemos }, journalEntry: { clientReference: { startsWith: toolPrefix(tool.id) } } }, select: { accountId: true }, distinct: ["accountId"] })).map((l) => l.accountId)
        : [];
      const reversed = await db.journalEntry.count({ where: { ...where, reversedBy: { isNot: null } } });
      const kept: string[] = [];
      let forgot = 0;
      for (let more = true; more; ) {
        const n = await db.$tx(async (tx) => {
          const locked = await lockError(tx, oldest.date);
          if (locked) throw new Refused(locked);
          const ids = (await tx.journalEntry.findMany({ where: { ...where, reversedBy: { is: null } }, select: { id: true }, take: REMOVE_BATCH })).map((e) => e.id);
          const gone = ids.length ? (await tx.journalEntry.deleteMany({ where: { id: { in: ids }, reversedBy: { is: null } } })).count : 0;
          more = ids.length === REMOVE_BATCH;
          // With nothing of the tool's left, its deposits are sales again, and
          // its withdrawals wages. A rule that still sent them to clearing, or
          // to what was owed, would keep them out of the profit and loss for good.
          if (more || (await tx.journalEntry.count({ where: { clientReference: { startsWith: toolPrefix(tool.id) }, reversedBy: { is: null } } }))) return gone;
          const rules = await tx.categoryRule.findMany({ where: { accountId: { in: [...(clearing ? [clearing.id] : []), ...owed] } }, select: { id: true, matchKey: true, accountId: true } });
          // Only this tool uses its clearing account. What is owed is shared, with
          // another payroll's rules and the person's own, so one there that
          // doesn't have the tool's name is told of and not deleted.
          const its = rules.filter((r) => r.accountId === clearing?.id || tool.bank.some((p) => containsPhrase(r.matchKey, p)));
          kept.push(...rules.filter((r) => !its.includes(r)).map((r) => r.matchKey));
          forgot = (await tx.categoryRule.deleteMany({ where: { id: { in: its.map((r) => r.id) } } })).count;
          return gone;
        }, WRITE_WAIT);
        removed += n;
      }
      return { removed, reversed, forgot, kept };
    });
    if (done.busy) return { ok: false, error: "A sync or another import is running for this company. Try again in a minute." };
    return { ok: true, ...done.value };
  } catch (e) {
    if (removed === 0) return fail(e);
    if (!(e instanceof Refused)) console.error("[tools]", e);
    return {
      ok: false,
      error: `${e instanceof Refused ? e.message : "Removing them stopped partway."} ${removed.toLocaleString("en-US")} ${removed === 1 ? "entry" : "entries"} from ${tool.name} were removed before it stopped. Remove the same days again to finish.`,
      partial: { removed },
    };
  }
}
