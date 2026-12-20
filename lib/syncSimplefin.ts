import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { simplefin, SIMPLEFIN_MAX_RANGE_DAYS, type SimplefinAccount, type SimplefinAccountSet, type SimplefinTxn } from "@/lib/simplefin";
import { bankOfAccount, isCashAccount, MERCURY_CHECKING_CODE } from "@/lib/accounts";
import { buildCategorizer } from "@/lib/categorize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { existingExternalIds, type ReportedBalance, type SyncOptions } from "@/lib/sync";
import { statementLines } from "@/lib/statementLines";
import { statementsThrough } from "@/lib/syncMercury";
import { Refused } from "@/lib/result";
import { mercuryIsLive } from "@/lib/settings";
import { toCents } from "@/lib/money";

// SimpleFIN Bridge's feed (lib/simplefin.ts). One connection carries every
// bank account the person linked at the bridge, and the protocol doesn't say
// what kind each is, so nothing books until a person says which of the
// company's bank accounts a SimpleFIN account feeds (the links below, kept on
// WorkspaceSettings.simplefinAccounts). A linked account's rows book like a
// statement's (lib/csvImport.ts): onto that bank account, the other side by
// the rules and the vendor table, paired with transfers, replayed by a rebuild.
//
// A statement file may be imported onto the same account for the years the
// bridge doesn't reach back to (a bank gives it about 90 days). The two never
// overlap: the feed leaves out rows dated on or before the last statement row,
// and an import leaves out rows dated from the feed's first booked day on
// (through its last, once the feed is stopped), so the statements never reach
// past the feed's first day while it runs (simplefinFeedSpan).

/** What the company decided about one SimpleFIN account. */
export type SimplefinLink = {
  /** The account's name at the bank, and the bank's, as the bridge last gave them. */
  name: string;
  bank: string;
  currency: string;
  /** The ledger account its rows book onto; null when it isn't imported. */
  accountId: string | null;
  /** Someone chose: an account, or not to import it. Until then it waits on Integrations. */
  decided: boolean;
};
export type SimplefinLinks = Record<string, SimplefinLink>;

/** A SimpleFIN account's key in the links: its connection and its id, which is unique only within one. */
export const linkKey = (a: { conn_id: string; id: string }) => JSON.stringify([a.conn_id, a.id]);

const short = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 24);
/** The link's key as Transaction.providerAccountId: short, and the same every sync. */
export const providerIdOf = (key: string) => `sfin_${short(key)}`;

/** The connection a link's key names, or null for a key that isn't one of ours. */
function connOf(key: string): string | null {
  try {
    const v: unknown = JSON.parse(key);
    return Array.isArray(v) && typeof v[0] === "string" ? v[0] : null;
  } catch {
    return null;
  }
}

/**
 * The SimpleFIN rows booked onto a ledger account, whichever link booked them
 * and whatever the links say now: a row's rawPayload opens with the account it
 * was booked onto (syncSimplefin below writes it so).
 */
const bookedOnto = (accountId: string) => ({ source: "SIMPLEFIN", rawPayload: { startsWith: `{"accountId":${JSON.stringify(accountId)},` } });

export function readLinks(json: Prisma.JsonValue | null | undefined): SimplefinLinks {
  const out: SimplefinLinks = {};
  if (!json || typeof json !== "object" || Array.isArray(json)) return out;
  for (const [key, v] of Object.entries(json)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const l = v as Record<string, unknown>;
    out[key] = {
      name: typeof l.name === "string" ? l.name : "",
      bank: typeof l.bank === "string" ? l.bank : "",
      currency: typeof l.currency === "string" ? l.currency : "USD",
      accountId: typeof l.accountId === "string" && l.accountId ? l.accountId : null,
      decided: l.decided === true,
    };
  }
  return out;
}

/** The links with what the bridge just listed: new accounts added undecided, names refreshed, choices kept. */
export function linksWith(links: SimplefinLinks, set: Pick<SimplefinAccountSet, "accounts" | "connections">): SimplefinLinks {
  const next: SimplefinLinks = { ...links };
  for (const a of set.accounts) {
    const key = linkKey(a);
    const had = next[key];
    next[key] = {
      name: a.name,
      bank: set.connections.get(a.conn_id) ?? had?.bank ?? "",
      currency: a.currency,
      accountId: had?.accountId ?? null,
      decided: had?.decided ?? false,
    };
  }
  return next;
}

export type SimplefinSyncResult = {
  created: number;
  skipped: number;
  errors: string[];
  /** See SyncResult.fetchedThrough in lib/sync.ts. */
  fetchedThrough: Date | null;
  reported?: ReportedBalance[];
  /** The links as they stand after this pull, for the caller to save; absent when the bridge couldn't be read. */
  links?: SimplefinLinks;
  /** Nothing was asked of the bridge: the last clean sync is too recent (lib/syncWorkspace.ts → simplefinRest). */
  rested?: boolean;
};

const DAY_MS = 86_400_000;
// One day inside the range the bridge is happy with (lib/simplefin.ts).
const WINDOW_MS = (SIMPLEFIN_MAX_RANGE_DAYS - 1) * DAY_MS;
// A first pull walks back this many windows at most, about a year and a half:
// each is a request, and the bridge allows about 24 a day.
const MAX_WINDOWS = 12;
// The walk stops after this many windows in a row with nothing: one quiet
// window (a savings account, a slow season) isn't the end of the history.
const QUIET_WINDOWS = 2;

const utcDay = (ms: number) => new Date(Math.floor(ms / DAY_MS) * DAY_MS);

/** The day a row posted. The bridge gives an instant; its UTC day is the bank's date (docs/simplefin/DECISIONS.md). */
export function simplefinDateOf(t: SimplefinTxn): Date {
  return utcDay(t.posted * 1000);
}

export function simplefinDescription(t: SimplefinTxn): string {
  const words = [t.description, t.payee, t.memo].map((v) => (v ?? "").trim().replace(/\s+/g, " ")).find((v) => v !== "");
  return (words ?? "SimpleFIN").slice(0, 300);
}

/** Signed cents: positive is money into the account, as the protocol has it. */
export function simplefinAmountCents(t: SimplefinTxn): number {
  return toCents(Number(t.amount));
}

export function simplefinExternalId(key: string, t: SimplefinTxn): string {
  return `${providerIdOf(key)}_${short(t.id)}`;
}

/** A bridge error as a sentence, naming the bank it is about when it says which. */
function errorSentence(e: { code: string; msg: string; conn_id?: string | null }, connections: Map<string, string>): string {
  const bank = e.conn_id ? connections.get(e.conn_id) : undefined;
  const fix = e.code.startsWith("con.auth") ? " Sign in to that bank again at bridge.simplefin.org." : "";
  return `${bank ? `${bank}: ` : "SimpleFIN: "}${e.msg}${fix}`;
}

type Target = { id: string; through: Date | null };

/** The ledger accounts the links point at that can take rows, and a sentence for each that can't. */
async function targetsOf(db: WorkspaceDb, links: SimplefinLinks): Promise<{ targets: Map<string, Target>; problems: string[] }> {
  const wanted = Object.entries(links).filter(([, l]) => l.accountId);
  const accounts = await db.account.findMany({
    where: { id: { in: wanted.map(([, l]) => l.accountId!) } },
    select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true, currency: true },
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const targets = new Map<string, Target>();
  const problems: string[] = [];
  for (const [key, link] of wanted) {
    const account = byId.get(link.accountId!);
    const label = link.bank ? `${link.bank} ${link.name}` : link.name;
    if (!account || account.isArchived || account.type !== "ASSET" || !isCashAccount(account)) {
      problems.push(`${label} is linked to an account that is archived or no longer a bank account. Choose another for it on Integrations.`);
      continue;
    }
    // A bank linked again at the bridge comes back under a new id, and so a
    // new key: the rows its old one booked here are the same bank rows under
    // other ids, so the feed carries on after them as it does after a statement.
    const [statements, earlier] = await Promise.all([
      statementsThrough(db, account.id),
      db.transaction.aggregate({
        where: { ...bookedOnto(account.id), isIgnored: false, providerAccountId: { not: providerIdOf(key) } },
        _max: { date: true },
      }),
    ]);
    const other = earlier._max.date;
    targets.set(key, { id: account.id, through: other && (!statements || other > statements) ? other : statements });
  }
  return { targets, problems };
}

export async function syncSimplefin(
  db: WorkspaceDb,
  accessUrl: string,
  storedLinks: SimplefinLinks,
  opts: SyncOptions = {}
): Promise<SimplefinSyncResult> {
  const startedAt = new Date();
  const res: SimplefinSyncResult = { created: 0, skipped: 0, errors: [], fetchedThrough: startedAt };
  const say = (e: string) => {
    if (!res.errors.includes(e)) res.errors.push(e);
  };
  const { targets, problems } = await targetsOf(db, storedLinks);
  problems.forEach(say);

  let links = storedLinks;
  // The newest answer for each account: its balance is the one to report.
  const latest = new Map<string, SimplefinAccount>();
  const rows = new Map<string, { key: string; t: SimplefinTxn }>();
  const take = (set: SimplefinAccountSet): number => {
    links = linksWith(links, set);
    res.links = links;
    for (const e of set.errors) {
      // gen.api is the bridge talking to us about how it was asked, "meant
      // for the developer and not the user": logged, not put on the row.
      if (e.code.startsWith("gen.api")) {
        console.error(`[sync] simplefin: ${e.msg}`);
        continue;
      }
      // A bank none of whose accounts import (a personal one at the same
      // bridge) has nothing of ours behind its error: it doesn't hold the
      // cursor, and isn't said at all once every account there was set not
      // to import.
      const theirs = e.conn_id ? Object.entries(links).filter(([k]) => connOf(k) === e.conn_id) : null;
      const one = e.conn_id && e.account_id ? links[linkKey({ conn_id: e.conn_id, id: e.account_id })] : undefined;
      const imports = !theirs || (one ? !!one.accountId : theirs.some(([, l]) => l.accountId));
      if (!imports && theirs!.length > 0 && theirs!.every(([, l]) => l.decided)) continue;
      say(errorSentence(e, set.connections));
      // A bank that didn't answer, or answered in part, is pulled again.
      if (imports) res.fetchedThrough = null;
    }
    set.rejected.forEach(say);
    let found = 0;
    for (const a of set.accounts) {
      const key = linkKey(a);
      if (!latest.has(key)) latest.set(key, a);
      if (!targets.has(key)) continue;
      for (const t of a.transactions) {
        found++;
        rows.set(simplefinExternalId(key, t), { key, t });
      }
    }
    return found;
  };

  try {
    if (targets.size === 0) {
      // Nothing to book: only the list of accounts, for someone to choose from.
      take(await simplefin.accounts(accessUrl, { balancesOnly: true }));
      res.fetchedThrough = null;
    } else if (opts.since && startedAt.getTime() - opts.since.getTime() < WINDOW_MS) {
      take(await simplefin.accounts(accessUrl, { start: utcDay(opts.since.getTime()) }));
    } else {
      // The history, newest window first, until it runs out.
      let end: Date | undefined;
      let start = utcDay(startedAt.getTime() - WINDOW_MS + DAY_MS);
      let quiet = 0;
      for (let n = 0; n < MAX_WINDOWS && quiet < QUIET_WINDOWS; n++) {
        quiet = take(await simplefin.accounts(accessUrl, { start, end })) === 0 ? quiet + 1 : 0;
        end = start;
        start = new Date(start.getTime() - WINDOW_MS);
      }
    }
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    res.fetchedThrough = null;
  }

  const existing = await existingExternalIds(db, [...rows.keys()]);
  const categorizer = rows.size > existing.size ? await buildCategorizer(db) : null;
  const bookings: FeedBooking[] = [];
  for (const [externalId, { key, t }] of rows) {
    const target = targets.get(key)!;
    const date = simplefinDateOf(t);
    const amountCents = simplefinAmountCents(t);
    // Pending rows aren't asked for; one sent anyway waits until it posts.
    // A statement's days are the statement's (see the top of this file).
    if (existing.has(externalId) || t.pending || t.posted === 0 || amountCents === 0 || (target.through && date <= target.through)) {
      res.skipped++;
      continue;
    }
    const description = simplefinDescription(t);
    bookings.push({
      externalId,
      source: "SIMPLEFIN",
      providerAccountId: providerIdOf(key),
      date,
      description,
      amountCents,
      currency: "USD",
      // accountId, description and amountCents are what a rebuild replays (lib/rebuild.ts).
      rawPayload: { accountId: target.id, description, amountCents, link: key, txn: t },
      lines: statementLines({ description, amountCents }, target.id, categorizer!),
    });
  }
  // Oldest first, as a statement books and for its reason (lib/csvImport.ts → readStatement).
  bookings.sort((a, b) => a.date.getTime() - b.date.getTime());
  const wrote = await bookFeedTransactions(db, bookings);
  if (wrote.retry) res.fetchedThrough = null;
  res.created = wrote.created;
  res.errors.push(...wrote.errors.map((e) => `${e.externalId}: ${e.error}`));

  res.reported = [...latest].flatMap(([key, a]) => {
    const target = targets.get(key);
    return target ? [{ accountId: target.id, cents: toCents(Number(a.balance)), currency: a.currency, asOf: new Date(a["balance-date"] * 1000).toISOString() }] : [];
  });
  return res;
}

/**
 * The first and last day the SimpleFIN feed has booked onto a ledger account,
 * or null when it has booked none, and whether it still feeds it (`live`:
 * connected, with a link pointing there). A statement imported onto the
 * account leaves those days to the feed, and while it is live every day after
 * them too (lib/csvImport.ts): a statement row booked past the feed's last day
 * would move the day the feed starts from (targetsOf) beyond rows the bank
 * hadn't posted yet, and the feed would then skip them. Read from the rows
 * themselves, so the days stay the feed's when the account is set not to
 * import or SimpleFIN is disconnected.
 */
/** Whether SimpleFIN is connected and an account of its feeds this one, booked anything yet or not. */
export async function simplefinFeeds(db: TenantDb, accountId: string): Promise<boolean> {
  const s = await db.workspaceSettings.findFirst({ select: { simplefinAccessUrl: true, simplefinAccounts: true } });
  return !!s?.simplefinAccessUrl && Object.values(readLinks(s.simplefinAccounts)).some((l) => l.accountId === accountId);
}

export async function simplefinFeedSpan(db: TenantDb, accountId: string): Promise<{ from: Date; to: Date; live: boolean } | null> {
  const [live, span] = await Promise.all([
    simplefinFeeds(db, accountId),
    db.transaction.aggregate({ where: bookedOnto(accountId), _min: { date: true }, _max: { date: true } }),
  ]);
  if (!span._min.date || !span._max.date) return null;
  return { from: span._min.date, to: span._max.date, live };
}

export type SimplefinChoice = { key: string; choice: { kind: "account"; accountId: string } | { kind: "new" } | { kind: "skip" } };

/**
 * Saves which ledger account each SimpleFIN account feeds. An account can be
 * fed by one SimpleFIN account, must be a US-dollar bank account no other feed
 * books into, and one whose rows are already in the books can't be pointed
 * somewhere else: its history would be split across two accounts. "new" makes
 * a bank account for it, named as the bank names it. Returns whether an
 * account was newly linked, which is when the caller pulls its history.
 *
 * All of the choices or none: a refusal is thrown inside the transaction, so
 * a bank account made for an earlier choice isn't left behind by a later one
 * that can't be saved.
 */
export async function saveSimplefinLinks(
  db: WorkspaceDb,
  choices: SimplefinChoice[]
): Promise<{ ok: true; linked: number } | { ok: false; error: string }> {
  const refuse = (error: string): never => {
    throw new Refused(error);
  };
  try {
    return await db.$tx(async (tx) => {
      const s = await tx.workspaceSettings.findFirst({ select: { simplefinAccounts: true, reportedBalances: true } });
      const links = readLinks(s?.simplefinAccounts);
      const fedBefore = Object.values(links).flatMap((l) => (l.accountId ? [l.accountId] : []));
      const mercuryLive = await mercuryIsLive(tx);
      // Mercury's own feed books every Mercury account onto 1070: the same
      // account through SimpleFIN as well would count it twice, as a
      // statement of it would (lib/csvImport.ts).
      const mercuryTwice = (name: string, label: string) =>
        mercuryLive && /\bmercury\b/i.test(name)
          ? refuse(
              `Mercury is connected, and its feed already books your Mercury accounts onto ${MERCURY_CHECKING_CODE}. Importing ${label} through SimpleFIN too would count them twice: choose “Don't import” for it.`
            )
          : null;
      let linked = 0;
      // The accounts being stopped first, whatever order they came in: one
      // stopped and another pointed at the ledger account it fed is one save
      // on Integrations, and the second mustn't find the first still there.
      const stopsFirst = [...choices].sort((a, b) => Number(b.choice.kind === "skip") - Number(a.choice.kind === "skip"));
      for (const { key, choice } of stopsFirst) {
        const link = links[key] ?? refuse("That account isn't on the SimpleFIN connection any more. Reload the page.");
        const label = link.bank ? `${link.bank} ${link.name}` : link.name;
        if (choice.kind === "skip") {
          links[key] = { ...link, accountId: null, decided: true };
          continue;
        }
        if (link.currency.toUpperCase() !== "USD") refuse(`${label} is in ${link.currency}. Only US-dollar accounts import.`);
        const booked = await tx.transaction.findFirst({
          where: { source: "SIMPLEFIN", providerAccountId: providerIdOf(key) },
          select: { rawPayload: true },
        });
        const rowsOn = booked?.rawPayload ? (JSON.parse(booked.rawPayload) as { accountId?: string }).accountId : undefined;
        let accountId: string;
        if (choice.kind === "new") {
          if (rowsOn) refuse(`${label} already has transactions in the books. Link it to the account they're on.`);
          mercuryTwice(label, label);
          accountId = await newBankAccount(tx, label);
        } else {
          const account =
            (await tx.account.findUnique({
              where: { id: choice.accountId },
              select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true, currency: true },
            })) ?? refuse("Account not found.");
          if (account.isArchived) refuse("Account not found.");
          if (account.type !== "ASSET" || !isCashAccount(account)) {
            refuse(`${account.code} ${account.name} isn't a bank account. Mark it as one on the Chart of accounts, or pick another.`);
          }
          if ((account.currency || "USD").toUpperCase() !== "USD") refuse(`${account.code} ${account.name} isn't a US-dollar account.`);
          // Mercury's 1070 counts as Mercury's whether or not Mercury is
          // connected yet: nothing stops Mercury being connected later, and
          // its first sync would book its whole history onto the account
          // SimpleFIN had been feeding (lib/syncMercury.ts → mercuryAccountsProblem
          // looks for statements and hand-made entries there, not a feed's rows).
          if (bankOfAccount(account.code, account) !== null) {
            refuse(
              account.code === MERCURY_CHECKING_CODE && !mercuryLive
                ? `${account.code} ${account.name} is where Mercury's own feed books once Mercury is connected. Pick another account, or “A new bank account”.`
                : `${account.code} ${account.name} is fed by another connection. Pick an account of its own.`
            );
          }
          mercuryTwice(account.name, label);
          if (rowsOn && rowsOn !== account.id) {
            refuse(`${label} already has transactions on another account. Link it to that one, or stop importing it.`);
          }
          accountId = account.id;
        }
        const taken = Object.entries(links).find(([k, l]) => k !== key && l.accountId === accountId);
        if (taken) refuse(`${taken[1].name} already feeds that account. Each SimpleFIN account needs a bank account of its own.`);
        if (link.accountId !== accountId) linked++;
        links[key] = { ...link, accountId, decided: true };
      }
      // An account no link feeds any more gets no fresh balance from the
      // bridge: its last one goes, as a disconnect's do (reportedWithout in
      // lib/syncWorkspace.ts), or Books against the bank would go on
      // comparing the books with the day it was stopped.
      const fedNow = new Set(Object.values(links).map((l) => l.accountId));
      const stopped = new Set(fedBefore.filter((id) => !fedNow.has(id)));
      const reported = (s?.reportedBalances ?? {}) as Record<string, unknown>;
      const stale = [...stopped].some((id) => id in reported);
      await tx.workspaceSettings.updateMany({
        data: {
          simplefinAccounts: links as Prisma.InputJsonValue,
          // A newly linked account has history to pull: the cursor starts over,
          // and the rows already booked are skipped by their ids.
          ...(linked > 0 ? { simplefinLastSyncAt: null } : {}),
          ...(stale ? { reportedBalances: Object.fromEntries(Object.entries(reported).filter(([id]) => !stopped.has(id))) as Prisma.InputJsonValue } : {}),
        },
      });
      return { ok: true as const, linked };
    });
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
}

// Where a bank account made for a SimpleFIN account goes: the first free code
// from 1100, below the 1200s (treasury).
const NEW_BANK_CODES = { from: 1100, to: 1199 };

async function newBankAccount(tx: TenantDb, name: string): Promise<string> {
  const taken = new Set((await tx.account.findMany({ select: { code: true } })).map((a) => a.code));
  for (let code = NEW_BANK_CODES.from; code <= NEW_BANK_CODES.to; code++) {
    if (taken.has(String(code))) continue;
    const made = await tx.account.create({
      data: { code: String(code), name: name.slice(0, 80), type: "ASSET", normalBalance: "DEBIT", isCash: true, description: "A bank account fed by SimpleFIN." },
      select: { id: true },
    });
    return made.id;
  }
  throw new Refused(`No free account code between ${NEW_BANK_CODES.from} and ${NEW_BANK_CODES.to}. Add the bank account on the Chart of accounts, then link it.`);
}
