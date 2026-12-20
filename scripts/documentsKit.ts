// What the invoice, bill, accrual and inventory suites share: a throwaway
// company with a bank that isn't connected, money in and out of it, and the
// cash statements as one string, to say they didn't move.
import type { WorkspaceDb } from "@/lib/db";
import { pickBankLine } from "@/lib/accounts";
import { createJournalEntry } from "@/lib/journal";
import { balanceSheet, cashFlow, profitAndLoss, trialBalance } from "@/lib/reports";
import { endOfDay, toInputDate } from "@/lib/period";

export function checker() {
  const counts = { pass: 0, fail: 0 };
  const check = (name: string, ok: boolean, detail: unknown = "") => {
    if (ok) counts.pass++;
    else counts.fail++;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  };
  /** Refused, with words that match. */
  const refused = (name: string, r: { ok: boolean; error?: string }, match: RegExp) => check(name, !r.ok && match.test(r.error ?? ""), r);
  return { counts, check, refused };
}

export const on = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
/** `n` days before today, as a ledger day. */
export const ago = (n: number) => {
  const t = new Date();
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - n));
};

export async function account(db: WorkspaceDb, code: string) {
  return db.account.findFirstOrThrow({ where: { code } });
}

let made = 0;
/** A bank row of `cents` (money in above zero), filed across `lines`, as a statement import would book it. */
export async function bankRow(db: WorkspaceDb, bankId: string, date: Date, cents: number, lines: Array<[string, number]>, description = "Bank row"): Promise<string> {
  const entry = await createJournalEntry(
    {
      date,
      memo: description,
      lines: [
        cents > 0 ? { accountId: bankId, debitCents: cents } : { accountId: bankId, creditCents: -cents },
        // Above zero is the side the money came from; below, a fee beside it.
        ...lines.map(([accountId, c]) => ((cents > 0) === (c > 0) ? { accountId, creditCents: Math.abs(c) } : { accountId, debitCents: Math.abs(c) })),
      ],
    },
    db
  );
  const t = await db.transaction.create({
    data: { source: "CSV", externalId: `kit-${++made}`, date, description, amountCents: cents, rawPayload: "{}", journalEntryId: entry.id },
    select: { id: true },
  });
  return t.id;
}

/** The category side of a transaction as "4000:108.00 2100:8.00". */
export async function filedTo(db: WorkspaceDb, transactionId: string): Promise<string> {
  const t = await db.transaction.findUniqueOrThrow({
    where: { id: transactionId },
    select: { source: true, amountCents: true, journalEntry: { select: { lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } } } } },
  });
  const lines = t.journalEntry!.lines;
  const bank = pickBankLine(t.source, lines, t.amountCents);
  return lines
    .filter((l) => l.id !== bank?.id)
    .map((l) => `${l.account.code}:${((l.creditCents || l.debitCents) / 100).toFixed(2)}`)
    .sort()
    .join(" ");
}

/** Every cash statement at several dates, as one string. */
export async function cashBooks(db: WorkspaceDb, dates: Date[]): Promise<string> {
  const out: unknown[] = [await db.journalEntry.count(), await db.journalLine.count()];
  for (const d of dates) {
    const to = endOfDay(d);
    out.push(toInputDate(d), await profitAndLoss(db, on(2000, 1, 1), to), await balanceSheet(db, to), await trialBalance(db, to), await cashFlow(db, on(2000, 1, 1), to));
  }
  return JSON.stringify(out);
}

/** A small repeatable source of numbers, so a failure can be run again. */
export function seeded(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return (s ^ (s >>> 13)) >>> 0;
  };
  return { int: (min: number, max: number) => min + (next() % (max - min + 1)), pick: <T>(xs: T[]): T => xs[next() % xs.length] };
}
