import { z } from "zod";
import { bankOfAccount, isCashAccount, pickBankLine } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { validateJournalLines } from "@/lib/journal";
import { booksLockedThrough, isLocked, oneAtATime } from "@/lib/lock";
import { addTransactionIn, checkEntryAccounts, checkTransactionAccounts, createManualEntryIn } from "@/lib/manual";
import { RECURRING_PREFIX, reservedPrefix } from "@/lib/ownEntries";
import { DAY_MS, FAR_PAST, formatDate, startOfDay, toInputDate } from "@/lib/period";
import { QBO_REFERENCE_PREFIX } from "@/lib/accounts";
import { carriedOver, FREQUENCIES, handled, nextAfter, outstanding, type Frequency, type Progress, type Schedule } from "@/lib/recurrence";
import { Refused, fail, type Result } from "@/lib/result";
import { readLinks } from "@/lib/simplefinLinks";

// What is booked again and again: rent from a bank with no feed, a month-end
// entry. A person writes it once; each time it falls due it books itself, or
// waits on the Recurring page for them to press Book. What it books is an
// entry or a transaction like one typed in by hand, by the same rules
// (lib/manual.ts), and is never touched from here again. See
// docs/bookkeeping.md → "Recurring entries".

/** As many as may be due on the day it is saved: a year of weeks, and some. More is a first date typed wrong. */
const MOST_DUE = 60;

const Cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER, "That amount is too large.");

export const RecurringInput = z.object({
  name: z.string().trim().min(1, "Say what it is.").max(200),
  /** Money out of or into a bank or card, whose line is the one on that side; null for a journal entry. */
  direction: z.enum(["OUT", "IN"]).nullable(),
  lines: z
    .array(z.object({ accountId: z.string().min(1, "Pick an account."), debitCents: Cents, creditCents: Cents, memo: z.string().trim().max(200).nullish() }))
    .min(2)
    .max(200),
  frequency: z.enum(Object.keys(FREQUENCIES) as [Frequency, ...Frequency[]]),
  firstOn: z.date(),
  lastOn: z.date().nullable(),
  monthEnd: z.boolean(),
  auto: z.boolean(),
});
export type RecurringInput = z.infer<typeof RecurringInput>;

const SELECT = {
  id: true,
  name: true,
  direction: true,
  frequency: true,
  firstOn: true,
  lastOn: true,
  monthEnd: true,
  auto: true,
  handledThrough: true,
  waiting: true,
  lines: {
    orderBy: { position: "asc" },
    select: {
      accountId: true,
      debitCents: true,
      creditCents: true,
      memo: true,
      account: { select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } },
    },
  },
} as const;

type LineAccount = { id: string; code: string; name: string; type: string; isCash: boolean; isArchived: boolean };
export type Recurring = Schedule &
  Progress & {
    id: string;
    name: string;
    direction: "OUT" | "IN" | null;
    auto: boolean;
    lines: Array<{ accountId: string; debitCents: number; creditCents: number; memo: string | null; account: LineAccount }>;
  };
type Lines = Array<Pick<Recurring["lines"][number], "accountId" | "debitCents" | "creditCents">>;

const asRecurring = (r: Omit<Recurring, "frequency" | "direction"> & { frequency: string; direction: string | null }) => r as Recurring;

const WRITE_WAIT = { maxWait: 10_000, timeout: 30_000 };

/** Where the money moves, and what it is for: the one line on its side, and the rest. */
function sides(direction: "OUT" | "IN", lines: Lines) {
  const through = lines.filter((l) => (direction === "OUT" ? l.creditCents : l.debitCents) > 0);
  if (through.length !== 1) throw new Refused("Pick one account the money moves through.");
  return {
    fundsAccountId: through[0].accountId,
    parts: lines.filter((l) => l !== through[0]).map((l) => ({ accountId: l.accountId, amountCents: l.debitCents + l.creditCents })),
  };
}

// ── What stops one being booked ─────────────────────────────────────────────

/**
 * Whether a connected bank or card books into an account by itself. What it is
 * asked of is every line: a payment typed in here and sent by the bank as well
 * is in the books twice, each time it falls due.
 */
async function feeds(db: TenantDb): Promise<(a: LineAccount) => boolean> {
  const s = await db.workspaceSettings.findFirst({
    select: { brexUserToken: true, meowApiKey: true, wiseApiToken: true, rampClientSecret: true, mercuryApiToken: true, simplefinAccessUrl: true, simplefinAccounts: true },
  });
  const linked = new Set(s?.simplefinAccessUrl ? Object.values(readLinks(s.simplefinAccounts)).map((l) => l.accountId) : []);
  const connected = {
    brex: !!s?.brexUserToken,
    meow: !!s?.meowApiKey,
    wise: !!s?.wiseApiToken,
    ramp: !!s?.rampClientSecret,
    mercury: !!s?.mercuryApiToken,
    simplefin: false,
  };
  return (a) => {
    const bank = bankOfAccount(a.code, a);
    return (bank !== null && connected[bank]) || (isCashAccount(a) && linked.has(a.id));
  };
}

/** Why it can't be booked as it stands: an account put away, or a bank connected, since it was written. */
function trouble(accounts: LineAccount[], fed: (a: LineAccount) => boolean): string | null {
  const archived = accounts.find((a) => a.isArchived);
  if (archived) return `${archived.code} ${archived.name} is archived. Pick another account, or restore it on the Chart of accounts.`;
  const bank = accounts.find(fed);
  return bank ? `${bank.name} is connected, so this arrives by itself and would be counted twice.` : null;
}

/** Why money can't move through its account any more: one that was a bank when it was written, and isn't marked as one now. */
function notABank(r: Recurring): string | null {
  if (!r.direction) return null;
  const { fundsAccountId } = sides(r.direction, r.lines);
  const a = r.lines.find((l) => l.accountId === fundsAccountId)!.account;
  if (a.type === "LIABILITY" || (a.type === "ASSET" && isCashAccount(a))) return null;
  return `${a.code} ${a.name} isn't marked as a bank account any more. Mark it as one on the Chart of accounts, or pick another account.`;
}

/** As far apart as a payment typed in and the bank's own can be dated (lib/duplicates.ts). */
const NEAR = 3 * DAY_MS;

/**
 * Which of `dates` the books have already, within days of it and for the same
 * amount on the same account. From a feed or a statement: a bank that was
 * connected for a while and isn't now sent these itself, and what fell due
 * meanwhile would be counted twice. Or under the same name, from a person who
 * typed it in, or from an earlier recurring entry like this one. They wait for
 * somebody to say.
 */
async function inTheBooks(db: TenantDb, r: Recurring, dates: Date[]): Promise<Set<number>> {
  return (await allInTheBooks(db, [{ r, dates }])).get(r.id) ?? new Set();
}

/**
 * inTheBooks for several at once, by id: one read of the entries around all
 * their days that carry one of their amounts, told apart here, where the
 * Recurring page and the close checklist asked once for each.
 */
async function allInTheBooks(db: TenantDb, asked: Array<{ r: Recurring; dates: Date[] }>): Promise<Map<string, Set<number>>> {
  const wanted = asked
    .filter((a) => a.dates.length > 0)
    .map(({ r, dates }) => {
      const fundsAccountId = r.direction && sides(r.direction, r.lines).fundsAccountId;
      const line = (fundsAccountId && r.lines.find((l) => l.accountId === fundsAccountId)) || r.lines[0];
      return { r, line, times: dates.map((d) => d.getTime()) };
    });
  const out = new Map<string, Set<number>>();
  if (wanted.length === 0) return out;
  const times = wanted.flatMap((w) => w.times);
  const rows = await db.journalEntry.findMany({
    where: {
      date: { gte: new Date(Math.min(...times) - NEAR), lte: new Date(Math.max(...times) + NEAR) },
      reversedBy: { is: null },
      lines: { some: { OR: wanted.map(({ line }) => ({ accountId: line.accountId, debitCents: line.debitCents, creditCents: line.creditCents })) } },
    },
    select: {
      date: true,
      memo: true,
      clientReference: true,
      transaction: { select: { source: true, isIgnored: true } },
      lines: { select: { accountId: true, debitCents: true, creditCents: true } },
    },
  });
  for (const { r, line, times: own } of wanted) {
    const name = r.name.toLowerCase();
    const like = rows.filter(
      (e) =>
        e.lines.some((l) => l.accountId === line.accountId && l.debitCents === line.debitCents && l.creditCents === line.creditCents) &&
        ((!!r.direction && !!e.transaction && e.transaction.source !== "MANUAL" && !e.transaction.isIgnored) ||
          (e.memo?.toLowerCase() === name && !e.clientReference?.startsWith(`${RECURRING_PREFIX}${r.id}:`)))
    );
    out.set(r.id, new Set(own.filter((t) => like.some((e) => Math.abs(startOfDay(e.date).getTime() - t) <= NEAR))));
  }
  return out;
}

/** Everything a booking would refuse about the accounts, whatever the date. */
async function checkAccounts(tx: TenantDb, direction: "OUT" | "IN" | null, lines: Lines): Promise<void> {
  const ids = lines.map((l) => l.accountId);
  const accounts = await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } });
  const wrong = trouble(accounts, await feeds(tx));
  if (wrong) throw new Refused(wrong);
  if (direction) await checkTransactionAccounts(tx, { direction, ...sides(direction, lines) });
  else await checkEntryAccounts(tx, ids);
}

// ── Booking ─────────────────────────────────────────────────────────────────

/** Its row, held for this transaction: a sync and a person pressing Book take turns. */
async function held(tx: TenantDb, id: string): Promise<Recurring> {
  await tx.$queryRaw`SELECT "id" FROM "RecurringEntry" WHERE "RecurringEntry"."workspaceId" = current_workspace_id() AND "id" = ${id} FOR UPDATE`;
  const r = await tx.recurringEntry.findUnique({ where: { id }, select: SELECT });
  if (!r) throw new Refused("That recurring entry is no longer here.");
  return asRecurring(r);
}

const isDue = (r: Recurring, today: Date, date: Date) => outstanding(r, today).some((d) => d.getTime() === date.getTime());

/** Books the one due on `date` and remembers that it did, in one transaction. */
async function bookIn(tx: TenantDb, r: Recurring, today: Date, date: Date): Promise<void> {
  await checkAccounts(tx, r.direction, r.lines);
  const clientReference = `${RECURRING_PREFIX}${r.id}:${toInputDate(date)}`;
  if (r.direction) {
    await addTransactionIn(tx, { direction: r.direction, date, description: r.name, clientReference, ...sides(r.direction, r.lines) });
  } else {
    await createManualEntryIn(tx, { date, memo: r.name, clientReference, lines: r.lines });
  }
  await tx.recurringEntry.update({ where: { id: r.id }, data: handled(r, today, date) });
}

/**
 * Books what has fallen due on those that book by themselves: after each
 * sync, on the same schedule for a company with no bank connected, and when
 * one is saved (`id`). A day in closed books is left waiting, as is one the
 * books seem to have already, and the ones after it are booked. One that can't
 * be booked doesn't hold up the others: the Recurring page says what is wrong
 * with it.
 */
export async function bookRecurring(db: WorkspaceDb, now = new Date(), id?: string): Promise<{ booked: number }> {
  const all = (await db.recurringEntry.findMany({ where: { auto: true, ...(id ? { id } : {}) }, orderBy: { createdAt: "asc" }, select: SELECT })).map(asRecurring);
  if (all.length === 0) return { booked: 0 };
  const [today, lockedThrough] = await Promise.all([companyToday(db, now), booksLockedThrough(db, { view: true })]);
  let booked = 0;
  for (const r of all) {
    try {
      for (const date of outstanding(r, today)) {
        if (isLocked(date, lockedThrough)) continue;
        // Read again under its lock: a person may have booked or changed it since.
        booked += await db.$tx(async (tx) => {
          const fresh = await held(tx, r.id);
          if (!fresh.auto || !isDue(fresh, today, date)) return 0;
          if ((await inTheBooks(tx, fresh, [date])).size > 0) return 0;
          await bookIn(tx, fresh, today, date);
          return 1;
        }, WRITE_WAIT);
      }
    } catch (e) {
      if (!(e instanceof Refused)) console.error("[recurring] booking what fell due:", e);
    }
  }
  return { booked };
}

/** Books one that is waiting. */
export async function bookOne(db: WorkspaceDb, id: string, date: Date, now = new Date()): Promise<Result> {
  return settle(db, id, date, now, bookIn);
}

/** Leaves one out of the books: it never falls due again. */
export async function skipOne(db: WorkspaceDb, id: string, date: Date, now = new Date()): Promise<Result> {
  return settle(db, id, date, now, async (tx, r, today) => {
    await tx.recurringEntry.update({ where: { id: r.id }, data: handled(r, today, date) });
  });
}

async function settle(db: WorkspaceDb, id: string, date: Date, now: Date, how: typeof bookIn): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const r = await held(tx, id);
      const today = await companyToday(tx, now);
      if (!isDue(r, today, date)) throw new Refused(`${r.name} isn't waiting for ${formatDate(date)}: it was booked or skipped already, or its dates have changed.`);
      await how(tx, r, today, date);
    }, WRITE_WAIT);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── Writing one ─────────────────────────────────────────────────────────────

/**
 * Adds one, or changes it. A change is to what is still to come: what it has
 * booked stays as it is. Made from an entry already in the books
 * (`fromEntryId`), it goes on from that one. Books what is due by then, if it
 * books by itself.
 */
export async function saveRecurring(
  db: WorkspaceDb,
  input: RecurringInput,
  opts: { id?: string; fromEntryId?: string } = {},
  now = new Date()
): Promise<{ ok: true; id: string; booked: number; due: number } | { ok: false; error: string }> {
  const { name, direction, lines, frequency, monthEnd, auto } = input;
  const schedule: Schedule = { frequency, monthEnd, firstOn: startOfDay(input.firstOn), lastOn: input.lastOn && startOfDay(input.lastOn) };
  try {
    const id = await db.$tx(async (tx) => {
      if (!opts.id) await oneAtATime(tx);
      const before = opts.id ? await held(tx, opts.id) : null;
      validateJournalLines(lines);
      if (lines.reduce((s, l) => s + l.debitCents - l.creditCents, 0) !== 0) throw new Refused("Debits must equal credits.");
      await checkAccounts(tx, direction, lines);

      const today = await companyToday(tx, now);
      if (schedule.firstOn < FAR_PAST || schedule.firstOn.getUTCFullYear() > today.getUTCFullYear() + 20) throw new Refused("Check the year of the first date.");
      if (schedule.lastOn && schedule.lastOn < schedule.firstOn) throw new Refused("It ends before it starts. Pick a later last date, or none.");
      const from = opts.fromEntryId ? await tx.journalEntry.findUnique({ where: { id: opts.fromEntryId }, select: { date: true } }) : null;
      if (opts.fromEntryId && !from) throw new Refused("The entry this was made from is no longer here.");
      const progress: Progress = before
        ? { handledThrough: carriedOver(before, schedule), waiting: before.waiting }
        : { handledThrough: from && startOfDay(from.date), waiting: [] };

      const due = outstanding({ ...schedule, ...progress }, today);
      const already = new Set(before ? outstanding(before, today).map((d) => d.getTime()) : []);
      if (due.length > Math.max(MOST_DUE, already.size)) throw new Refused(`${due.length} of these would be due already. Pick a later first date, and import what came before it.`);
      if (due.length === 0 && !nextAfter(schedule, progress.handledThrough ?? null)) throw new Refused("It would never fall due: its last date is before the next one.");
      // One that a close overtook waits; one that starts behind it was never going to be booked.
      const lockedThrough = await booksLockedThrough(tx);
      const closed = due.find((d) => isLocked(d, lockedThrough) && !already.has(d.getTime()));
      if (closed) throw new Refused(`It would be due on ${formatDate(closed)}, and the books are closed through ${formatDate(lockedThrough!)}. Pick a first date after that.`);

      const data = { name, direction, auto, ...schedule };
      const rows = lines.map((l, position) => ({ position, accountId: l.accountId, debitCents: l.debitCents, creditCents: l.creditCents, memo: l.memo || null }));
      if (before) {
        await tx.recurringLine.deleteMany({ where: { recurringId: before.id } });
        await tx.recurringEntry.update({ where: { id: before.id }, data: { ...data, ...progress } });
        await tx.recurringLine.createMany({ data: rows.map((l) => ({ ...l, recurringId: before.id })) });
        return before.id;
      }
      // Not twice from a form sent from two tabs, or a call sent again.
      const same = await tx.recurringEntry.findFirst({ where: { name, frequency, firstOn: schedule.firstOn }, select: { id: true } });
      if (same) throw new Refused(`${name} is here already, on those dates. If this is another one, give it its own name.`);
      const made = await tx.recurringEntry.create({ data: { ...data, ...progress }, select: { id: true } });
      await tx.recurringLine.createMany({ data: rows.map((l) => ({ ...l, recurringId: made.id })) });
      return made.id;
    }, WRITE_WAIT);
    const { booked } = auto ? await bookRecurring(db, now, id) : { booked: 0 };
    const saved = asRecurring(await db.recurringEntry.findUniqueOrThrow({ where: { id }, select: SELECT }));
    return { ok: true, id, booked, due: outstanding(saved, await companyToday(db, now)).length };
  } catch (e) {
    return fail(e);
  }
}

/** Takes it off the list. What it booked stays in the books. */
export async function removeRecurring(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    const { count } = await db.recurringEntry.deleteMany({ where: { id } });
    return count ? { ok: true } : { ok: false, error: "That recurring entry is no longer here." };
  } catch (e) {
    return fail(e);
  }
}

// ── Showing them ────────────────────────────────────────────────────────────

type RecurringStanding = {
  recurring: Recurring;
  amountCents: number;
  /** Due and not booked, oldest first. */
  due: Array<{
    date: Date;
    closed: boolean;
    /** The books have one like it around that day, so it waits for a person to say whether this is another. */
    inBooks: boolean;
  }>;
  /** The next day after today, or null once it has ended. */
  next: Date | null;
  /** Why it can't be booked, or null. */
  problem: string | null;
};

/** Each of them with what is due: what needs a person first, then by the next day. */
export async function recurringStandings(db: TenantDb, today: Date, id?: string): Promise<RecurringStanding[]> {
  const all = (await db.recurringEntry.findMany({ where: id ? { id } : {}, orderBy: [{ name: "asc" }, { id: "asc" }], select: SELECT })).map(asRecurring);
  if (all.length === 0) return [];
  const [lockedThrough, fed] = await Promise.all([booksLockedThrough(db, { view: true }), feeds(db)]);
  const dues = all.map((r) => ({ r, dates: outstanding(r, today) }));
  const inBooks = await allInTheBooks(db, dues);
  const standings: RecurringStanding[] = [];
  for (const { r, dates: due } of dues) {
    const past = r.handledThrough && r.handledThrough > today ? r.handledThrough : today;
    const there = inBooks.get(r.id) ?? new Set<number>();
    standings.push({
      recurring: r,
      amountCents: r.lines.reduce((s, l) => s + l.debitCents, 0),
      due: due.map((date) => ({ date, closed: isLocked(date, lockedThrough), inBooks: there.has(date.getTime()) })),
      next: nextAfter(r, past),
      problem: trouble(r.lines.map((l) => l.account), fed) ?? notABank(r),
    });
  }
  return standings.sort((a, b) => Number(b.due.length > 0) - Number(a.due.length > 0) || (a.next?.getTime() ?? Infinity) - (b.next?.getTime() ?? Infinity));
}

/**
 * The form for an entry already in the books, to be booked again: "Make it
 * recurring". Only one written by hand. A feed brings its own rows again, and
 * the app's own entries follow the register they came from.
 */
export async function recurringFrom(
  db: TenantDb,
  entryId: string
): Promise<{ ok: true; draft: Pick<RecurringInput, "name" | "direction" | "lines" | "firstOn"> } | { ok: false; error: string }> {
  const e = await db.journalEntry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      date: true,
      memo: true,
      clientReference: true,
      reversesId: true,
      reversedBy: { select: { id: true } },
      transaction: {
        select: {
          source: true,
          description: true,
          amountCents: true,
          loanPayment: { select: { entryId: true, loan: { select: { liabilityAccountId: true, interestAccountId: true, pastInterestAccountIds: true } } } },
        },
      },
      lines: {
        select: { accountId: true, debitCents: true, creditCents: true, memo: true, nativeCurrency: true, account: { select: { code: true, type: true, isCash: true } } },
        orderBy: [{ debitCents: "desc" }, { creditCents: "desc" }, { id: "asc" }],
      },
    },
  });
  if (!e) return { ok: false, error: "That entry is no longer here." };
  if (!canRecur(e)) return { ok: false, error: "Only an entry you wrote yourself can be made recurring." };
  const t = e.transaction;
  const lines = wholePayment(e.id, t?.loanPayment ?? null, e.lines.map(({ accountId, debitCents, creditCents, memo }) => ({ accountId, debitCents, creditCents, memo })));
  const bank = t && pickBankLine(t.source, e.lines, t.amountCents);
  const direction = !t ? null : t.amountCents < 0 ? ("OUT" as const) : ("IN" as const);
  // One with two lines on the money's side was edited past what the short form holds: the same entry, as debits and credits.
  const simple = !!bank && e.lines.filter((l) => (direction === "OUT" ? l.creditCents : l.debitCents) > 0).length === 1;
  return { ok: true, draft: { name: (e.memo || t?.description || "").slice(0, 200), direction: simple ? direction : null, lines, firstOn: startOfDay(e.date) } };
}

/**
 * A loan payment as it was before it was split, all of it on the loan: each
 * month's interest is its own, and lib/loans.ts splits what is booked whole.
 * Repeated as split, every payment would carry this one's interest.
 */
function wholePayment(
  entryId: string,
  payment: { entryId: string; loan: { liabilityAccountId: string; interestAccountId: string; pastInterestAccountIds: string[] } } | null,
  lines: RecurringInput["lines"]
): RecurringInput["lines"] {
  if (payment?.entryId !== entryId) return lines;
  const { liabilityAccountId, interestAccountId, pastInterestAccountIds } = payment.loan;
  const split = new Set([liabilityAccountId, interestAccountId, ...pastInterestAccountIds]);
  const paid = lines.filter((l) => l.debitCents > 0);
  if (paid.length === 0 || !paid.every((l) => split.has(l.accountId))) return lines;
  return [{ accountId: liabilityAccountId, debitCents: paid.reduce((s, l) => s + l.debitCents, 0), creditCents: 0, memo: null }, ...lines.filter((l) => l.debitCents === 0)];
}

/** Whether "Make it recurring" is offered on an entry. */
export function canRecur(e: {
  clientReference: string | null;
  reversesId: string | null;
  reversedBy: { id: string } | null;
  transaction: { source: string } | null;
}): boolean {
  // An entry brought in from another ledger is a person's own, though its
  // reference is one callers may not give.
  const own = !reservedPrefix(e.clientReference) || !!e.clientReference?.startsWith(QBO_REFERENCE_PREFIX);
  return !e.reversesId && !e.reversedBy && (e.transaction === null || e.transaction.source === "MANUAL") && own;
}
