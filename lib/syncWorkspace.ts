import { onAmplify } from "@/lib/amplify";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { syncBrex, type ReportedBalance, type SyncResult } from "@/lib/sync";
import { MEOW_HISTORY_DAYS, syncMeow, type MeowSyncResult } from "@/lib/syncMeow";
import { syncWise, type WiseSyncResult } from "@/lib/syncWise";
import { syncRamp, type RampSyncResult } from "@/lib/syncRamp";
import { syncMercury, type MercurySyncResult } from "@/lib/syncMercury";
import { syncSimplefin, type SimplefinSyncResult } from "@/lib/syncSimplefin";
import { readLinks } from "@/lib/simplefinLinks";
import { oneAtATime } from "@/lib/lock";
import { DAY_MS } from "@/lib/period";
import {
  ensureWorkspaceSettings,
  updateWorkspaceSettings,
  workspaceSettings,
  type SecretField,
  type WorkspaceSettingsRow,
} from "@/lib/settings";
import { fail, publicMessage } from "@/lib/result";
import { bankOfAccount } from "@/lib/accounts";
import { ensureDefaultAccountCodes } from "@/lib/workspaces";
import { recategorizeUncategorized } from "@/lib/categorize/recategorize";
import { bookDepreciation } from "@/lib/assets";
import { splitLoanPayments } from "@/lib/loans";
import { bookRecurring } from "@/lib/recurring";
import { autoMatchTransfers, pairMercuryInternalTransfers } from "@/lib/transfers";
import { rebookMercuryIoPayments } from "@/lib/rebuild";

// One workspace's banks, pulled. Shared by the Integrations buttons, the
// 12-hourly cron and the MCP tool, so the sequence — each provider, then a
// re-categorise pass — is decided in one place.

// Also the order Integrations and the Overview list them in: the cards, then the banks.
export type SyncTarget = "brex" | "ramp" | "mercury" | "meow" | "wise" | "simplefin";
export const ALL_TARGETS: SyncTarget[] = ["brex", "ramp", "mercury", "meow", "wise", "simplefin"];
// The order a full sync pulls them in: Mercury before Ramp, so a failed Ramp
// payment whose money Mercury booked back in this same sync is seen as
// settled, not reported as needing a reversal until the next one.
const SYNC_ORDER: SyncTarget[] = ["brex", "mercury", "ramp", "meow", "wise", "simplefin"];

// An incremental pull reaches back this far behind lastSyncAt: a bank can
// post a row days after its date, and the externalId dedupe makes the overlap
// free. A first sync (no lastSyncAt) pulls the history (all of Brex's,
// Ramp's and Mercury's, ten years of Wise's, a year of Meow's); so does one
// whose last clean pull is older than FULL_PULL_AFTER_DAYS (M16).
const OVERLAP_DAYS = 14;
// Meow's startTime may filter on when a transaction happened rather than when
// it posted (unverified), and rows that aren't POSTED yet aren't stored — so a
// deposit held longer than the overlap would fall outside every later pull.
// A wider window costs only requests; the dedupe makes it free (A3-32).
const MEOW_OVERLAP_DAYS = 45;
// A Ramp charge can clear weeks after its swipe (a hotel, a car hire), and the
// swipe is the only date Ramp filters charges on; a payment can fail days
// after it was booked, and only a payment the pull still sees is noticed.
const RAMP_OVERLAP_DAYS = 45;
// Mercury filters on when a row was created and Frac books it only once it
// posts: a card hold can stay pending for 30 business days — 47 calendar
// days across the year-end holidays — and a booked row that Mercury later
// reverses is only noticed while it is still in the pull. (A row that posts
// later still, a check cashed months on, comes in by its posted date:
// lib/syncMercury.ts → mercuryWalks.)
const MERCURY_OVERLAP_DAYS = 60;
// SimpleFIN asks for an overlap of about five days; a row a bank posts late
// is found by a wider one, and each sync is one request either way.
const SIMPLEFIN_OVERLAP_DAYS = 10;
const FULL_PULL_AFTER_DAYS = 90;
// The bridge refreshes a bank about once a day, allows about 24 requests a
// day, and disables a connection that goes well past that. Sync is every
// member's button and an assistant's tool, so a sync within this long of the
// last one asks the bridge nothing: the last clean one, or the last attempt,
// since a bank stuck on an error is asked about again on every sync that
// isn't clean. An object, so verify:simplefin can set it to zero.
export const simplefinRest = { ms: 60 * 60_000 };

/**
 * Whether a SimpleFIN sync at `now` would ask the bridge too soon after the
 * last. Linking an account clears both times (saveSimplefinLinks), so its
 * history is pulled at once.
 */
export function simplefinRests(s: { simplefinLastSyncAt: Date | null; simplefinLastAttemptAt: Date | null }, now: Date, restMs = simplefinRest.ms): boolean {
  const recent = (at: Date | null) => !!at && now.getTime() - at.getTime() < restMs;
  return recent(s.simplefinLastSyncAt) || recent(s.simplefinLastAttemptAt);
}

/**
 * Where a Wise pull starts from: the cursor, but no later than the last time
 * Wise's balances were seen (`asOf` in the reported balances, written by every
 * sync that finds them). From 2026-10-30 to 2026-12-14 the sync advanced the
 * cursor on an empty balance list while booking nothing (docs/wise.md →
 * "Personal tokens can't list balances"); this reaches back over that, and
 * over any cursor that moves without the balances being seen. Never seen:
 * the whole history.
 */
export function wiseCursor(lastSyncAt: Date | null, seenAt: Date | null): Date | null {
  if (!lastSyncAt || !seenAt) return null;
  return seenAt < lastSyncAt ? seenAt : lastSyncAt;
}

/** When the sync last saw a Wise balance: the latest `asOf` among the Wise ledgers' reported balances. Exported for verify:sync. */
export async function wiseSeenAt(db: WorkspaceDb, reportedBalances: Prisma.JsonValue | null): Promise<Date | null> {
  const reported = (reportedBalances ?? {}) as Record<string, { asOf?: unknown } | undefined>;
  const accounts = await db.account.findMany({ where: { id: { in: Object.keys(reported) } }, select: { id: true, code: true } });
  const seen = accounts
    .filter((a) => bankOfAccount(a.code) === "wise")
    .map((a) => Date.parse(String(reported[a.id]?.asOf)))
    .filter((t) => !Number.isNaN(t));
  return seen.length ? new Date(Math.max(...seen)) : null;
}

export function pullSince(lastSyncAt: Date | null, now = new Date(), overlapDays = OVERLAP_DAYS): Date | undefined {
  if (!lastSyncAt) return undefined;
  const age = now.getTime() - lastSyncAt.getTime();
  if (age > FULL_PULL_AFTER_DAYS * DAY_MS) return undefined;
  return new Date(lastSyncAt.getTime() - overlapDays * DAY_MS);
}

/**
 * Where a Meow pull starts. As pullSince, but Meow's "whole history" is only
 * its last MEOW_HISTORY_DAYS (lib/syncMeow.ts): after a gap longer than that
 * (a company nobody opened for fourteen months, which the schedule stops
 * syncing after ninety days) a full pull would leave out the rows between
 * the cursor and a year ago, and then move the cursor past them. So a long
 * gap starts from the cursor less the overlap when that is further back.
 */
export function meowSince(lastSyncAt: Date | null, now = new Date()): Date | undefined {
  const since = pullSince(lastSyncAt, now, MEOW_OVERLAP_DAYS);
  if (since || !lastSyncAt) return since;
  const behindCursor = lastSyncAt.getTime() - MEOW_OVERLAP_DAYS * DAY_MS;
  return new Date(Math.min(behindCursor, now.getTime() - MEOW_HISTORY_DAYS * DAY_MS));
}

export type SyncSummary = {
  brex?: SyncResult;
  meow?: MeowSyncResult;
  wise?: WiseSyncResult;
  ramp?: RampSyncResult;
  mercury?: MercurySyncResult;
  simplefin?: SimplefinSyncResult;
  /** Still-uncategorised lines given another go with what the workspace knows now. */
  recategorized?: number;
  /** Transfers between the company's own banks paired up. */
  transfersPaired?: number;
  /** The feed booked, but the pairing/recategorising pass after it failed (A3-22). */
  finishError?: string;
};

export type SyncAllResult = {
  ran: Array<{ target: SyncTarget; result: SyncSummary }>;
  /** Connected providers whose sync threw. The others still ran. */
  failed: Array<{ target: SyncTarget; error: string }>;
  /** Not connected, so nothing was attempted. */
  skipped: SyncTarget[];
  recategorized: number;
  transfersPaired: number;
  /** The post-sync pass threw; the feeds themselves landed. */
  finishError?: string;
};

/**
 * One provider's sync, stamping its own lastSyncAt. Returns null when that
 * provider isn't connected, so a caller can tell "nothing to do" apart from
 * "ran and found nothing". Does not re-categorise: the caller does that once,
 * however many providers it ran.
 */
// The accounts a bank's sync books to and stops without (lib/sync.ts,
// lib/syncMeow.ts, lib/syncWise.ts each throw on a missing one).
const FEED_ACCOUNT_CODES: Partial<Record<SyncTarget, string[]>> = {
  brex: ["1010", "2000"],
  meow: ["1020", "2000"],
  wise: ["1030", "1090"],
};

function connected(target: SyncTarget, s: WorkspaceSettingsRow): boolean {
  return target === "brex" ? !!s.brexUserToken : target === "meow" ? !!s.meowApiKey : target === "wise" ? !!s.wiseApiToken : false;
}

/** What a sync leaves on the settings row: its cursor, the attempt, and what the bank reported. */
type SyncPatch = { [K in `${SyncTarget}LastSyncAt` | `${SyncTarget}LastAttemptAt`]?: Date | null } & {
  [K in `${SyncTarget}LastError`]?: string | null;
} & { reportedBalances?: Prisma.InputJsonValue; simplefinAccounts?: Prisma.InputJsonValue };

/**
 * Writes what a sync found. `merging`: the patch is built from what is on the
 * row now (the other banks' reported balances, the SimpleFIN choices), so it
 * is read and written in one transaction with the row held: a disconnect or
 * an account choice saved in between would otherwise be written over with
 * what this read before it.
 */
async function record(db: WorkspaceDb, merging: boolean, build: (reader: TenantDb) => Promise<SyncPatch>): Promise<void> {
  if (!merging) {
    await updateWorkspaceSettings(db, await build(db));
    return;
  }
  await db.$tx(async (tx) => {
    await oneAtATime(tx);
    await tx.workspaceSettings.updateMany({ data: await build(tx) });
  });
}

export async function syncProvider(
  db: WorkspaceDb,
  target: SyncTarget,
  s: WorkspaceSettingsRow
): Promise<SyncSummary | null> {
  // lastSyncAt is the cursor: advanced only when every fetch in the pull
  // succeeded (fetchedThrough), so a failed feed is pulled again next time
  // rather than skipped past (M16). So is a row that failed to book for a
  // reason that may pass — a busy database, a rate-limited bank (S11); a row
  // that can never book (it fails validation) doesn't hold it back.
  //
  // Every attempt is recorded with what went wrong, if anything (S46): the
  // Integrations row and the Overview say so, whoever started the sync — the
  // button, an assistant, or the twice-daily schedule.
  //
  // `same`: the credentials it ran with are still the saved ones. A bank
  // disconnected while it ran had its reported balances taken out
  // (reportedWithout); putting this sync's back would leave the books
  // compared against a bank nobody syncs. One reconnected or repointed had
  // its cursor reset, which this sync's mustn't overwrite either. Each feed
  // asks the same question (`current`) just before it books, so a credential
  // replaced or removed mid-pull books nothing (lib/sync.ts → credentialChanged).
  const attemptedAt = new Date();
  try {
    // A company with a business type starts without the banks' own accounts
    // (lib/workspaces.ts → chartFor); each bank's arrive with its first sync.
    // Ramp and Mercury see to theirs, once they know what the bank holds.
    const own = FEED_ACCOUNT_CODES[target];
    if (own && connected(target, s)) await ensureDefaultAccountCodes(db, own);
    if (target === "brex") {
      const token = s.brexUserToken;
      if (!token) return null;
      const same = (reader: TenantDb) => sameCredential(reader, "brexUserToken", token);
      const brex = await syncBrex(db, token, { since: pullSince(s.brexLastSyncAt), current: () => same(db) });
      await record(db, !!brex.reported, async (reader) => {
        const still = await same(reader);
        return {
          ...(brex.fetchedThrough && still ? { brexLastSyncAt: brex.fetchedThrough } : {}),
          brexLastAttemptAt: attemptedAt,
          brexLastError: syncProblem(brex.errors),
          ...(brex.reported && still ? { reportedBalances: await withReported(reader, brex.reported) } : {}),
        };
      });
      return { brex };
    }
    if (target === "ramp") {
      const { rampClientId: clientId, rampClientSecret: clientSecret, rampEntityId: entityId } = s;
      if (!clientId || !clientSecret) return null;
      // The app or entity changing while this ran resets the cursor too
      // (saveRampCredentials), so all three must still be the saved ones.
      const same = async (reader: TenantDb) =>
        (await sameCredential(reader, "rampClientSecret", clientSecret)) && (await sameRampSource(reader, clientId, entityId));
      const ramp = await syncRamp(db, { clientId, clientSecret, entityId }, { since: pullSince(s.rampLastSyncAt, new Date(), RAMP_OVERLAP_DAYS), current: () => same(db) });
      const keep = !!ramp.fetchedThrough && (await same(db));
      await updateWorkspaceSettings(db, {
        ...(keep ? { rampLastSyncAt: ramp.fetchedThrough } : {}),
        rampLastAttemptAt: attemptedAt,
        rampLastError: syncProblem(ramp.errors),
      });
      return { ramp };
    }
    if (target === "mercury") {
      const token = s.mercuryApiToken;
      if (!token) return null;
      const same = (reader: TenantDb) => sameCredential(reader, "mercuryApiToken", token);
      const mercury = await syncMercury(db, token, {
        since: pullSince(s.mercuryLastSyncAt, new Date(), MERCURY_OVERLAP_DAYS),
        current: () => same(db),
      });
      const keep = !!mercury.fetchedThrough && (await same(db));
      // The IO card's whole history just booked: it is live from now on, and
      // the payments to it booked as spend until now move onto the card, so
      // the spend isn't counted twice (lib/rebuild.ts). After every sync
      // while it is live, so a move that failed is tried again (R-M29); the
      // ones that can't move are said once, when the card turns on.
      if (mercury.cardTurnedOn && keep) await updateWorkspaceSettings(db, { mercuryCardSince: attemptedAt });
      if ((mercury.cardTurnedOn && keep) || s.mercuryCardSince) {
        const moved = await rebookMercuryIoPayments(db);
        mercury.errors.push(...moved.errors, ...(mercury.cardTurnedOn ? moved.stuck : []));
      }
      await record(db, !!mercury.reported, async (reader) => {
        const still = await same(reader);
        return {
          ...(keep && still ? { mercuryLastSyncAt: mercury.fetchedThrough } : {}),
          mercuryLastAttemptAt: attemptedAt,
          mercuryLastError: syncProblem(mercury.errors),
          ...(mercury.reported && still ? { reportedBalances: await withReported(reader, mercury.reported) } : {}),
        };
      });
      return { mercury };
    }
    if (target === "simplefin") {
      const accessUrl = s.simplefinAccessUrl;
      if (!accessUrl) return null;
      // Nothing is written on a rest, the attempt's time least of all: the
      // rest is measured from it.
      if (simplefinRests(s, attemptedAt)) {
        return { simplefin: { created: 0, skipped: 0, errors: [], fetchedThrough: null, rested: true } };
      }
      const ranWith = readLinks(s.simplefinAccounts);
      const same = (reader: TenantDb) => sameCredential(reader, "simplefinAccessUrl", accessUrl);
      const simplefin = await syncSimplefin(db, accessUrl, ranWith, {
        since: pullSince(s.simplefinLastSyncAt, new Date(), SIMPLEFIN_OVERLAP_DAYS),
        current: () => same(db),
      });
      await record(db, true, async (reader) => {
        const still = await same(reader);
        // An account linked while this ran has history this pull didn't ask
        // for (saveSimplefinLinks reset the cursor for it): the cursor stays.
        const now = await reader.workspaceSettings.findFirst({ select: { simplefinAccounts: true } });
        const linksNow = readLinks(now?.simplefinAccounts);
        const linked = (links: ReturnType<typeof readLinks>) =>
          JSON.stringify(Object.entries(links).flatMap(([k, l]) => (l.accountId ? [[k, l.accountId]] : [])).sort());
        const keep = !!simplefin.fetchedThrough && still && linked(linksNow) === linked(ranWith);
        // Nor does an account set not to import while this ran get its balance
        // put back: saveSimplefinLinks took it out, and no later sync would.
        const fedNow = new Set(Object.values(linksNow).map((l) => l.accountId));
        const reported = (simplefin.reported ?? []).filter((r) => fedNow.has(r.accountId));
        return {
          ...(keep ? { simplefinLastSyncAt: simplefin.fetchedThrough } : {}),
          simplefinLastAttemptAt: attemptedAt,
          simplefinLastError: syncProblem(simplefin.errors),
          // The bridge's list of accounts, with the choices as they are now: one
          // made while this ran is kept, not overwritten with what it read, and
          // what this pull found an account owed is for the choice it ran with.
          ...(simplefin.links && still
            ? {
                simplefinAccounts: Object.fromEntries(
                  Object.entries(simplefin.links).map(([k, l]) => {
                    const chosen = linksNow[k];
                    if (!chosen) return [k, l];
                    if (chosen.accountId === (ranWith[k]?.accountId ?? null)) return [k, { ...l, accountId: chosen.accountId, decided: chosen.decided }];
                    return [k, { ...chosen, name: l.name, bank: l.bank, currency: l.currency }];
                  })
                ) as Prisma.InputJsonValue,
              }
            : {}),
          ...(reported.length && still ? { reportedBalances: await withReported(reader, reported) } : {}),
        };
      });
      delete simplefin.links;
      return { simplefin };
    }
    if (target === "wise") {
      const { wiseApiToken: token, wiseProfileId: profileId } = s;
      if (!token) return null;
      // The profile too: saveWiseToken resets the cursor when it changes.
      const same = async (reader: TenantDb) => (await sameCredential(reader, "wiseApiToken", token)) && (await samePlain(reader, { wiseProfileId: profileId }));
      const cursor = wiseCursor(s.wiseLastSyncAt, await wiseSeenAt(db, s.reportedBalances));
      const wise = await syncWise(db, token, profileId, { since: pullSince(cursor), current: () => same(db) });
      await record(db, !!wise.reported || !!wise.unreported, async (reader) => {
        const still = await same(reader);
        return {
          ...(wise.fetchedThrough && still ? { wiseLastSyncAt: wise.fetchedThrough } : {}),
          wiseLastAttemptAt: attemptedAt,
          wiseLastError: syncProblem(wise.errors),
          ...((wise.reported || wise.unreported) && still
            ? { reportedBalances: await withReported(reader, wise.reported ?? [], wise.unreported) }
            : {}),
        };
      });
      return { wise };
    }
    const { meowApiKey: apiKey, meowEntityId: entityId } = s;
    if (!apiKey) return null;
    // The entity too: saveMeowKey resets the cursor when it changes.
    const same = async (reader: TenantDb) => (await sameCredential(reader, "meowApiKey", apiKey)) && (await samePlain(reader, { meowEntityId: entityId }));
    const meow = await syncMeow(db, apiKey, entityId, { since: meowSince(s.meowLastSyncAt), current: () => same(db) });
    await record(db, !!meow.reported || !!meow.unreported, async (reader) => {
      const still = await same(reader);
      return {
        ...(meow.fetchedThrough && still ? { meowLastSyncAt: meow.fetchedThrough } : {}),
        meowLastAttemptAt: attemptedAt,
        meowLastError: syncProblem(meow.errors),
        ...((meow.reported || meow.unreported) && still
          ? { reportedBalances: await withReported(reader, meow.reported ?? [], meow.unreported) }
          : {}),
      };
    });
    return { meow };
  } catch (e) {
    // The provider threw outright (the database, usually): say so on its row
    // too, then let the caller report it as before.
    await updateWorkspaceSettings(db, {
      [`${target}LastAttemptAt`]: attemptedAt,
      [`${target}LastError`]: syncProblem([publicMessage(e, `[sync] ${target}`)]),
    }).catch(() => {});
    throw e;
  }
}

/**
 * Whether the credential a sync ran with is still the saved one. A
 * disconnect (or new credentials) while it ran cleared the cursor; stamping
 * it afterwards would make the next connection start from this one's
 * history and skip everything older (A3-30).
 */
async function sameCredential(db: TenantDb, field: SecretField, used: string): Promise<boolean> {
  try {
    return (await workspaceSettings(db))[field] === used;
  } catch {
    return false;
  }
}

/** Whether these plaintext settings (a Meow entity, a Wise profile) are still what a sync ran with. */
async function samePlain(db: TenantDb, used: { meowEntityId?: string | null; wiseProfileId?: string | null }): Promise<boolean> {
  const now = await db.workspaceSettings.findFirst({ select: { meowEntityId: true, wiseProfileId: true } });
  if (!now) return false;
  return Object.entries(used).every(([k, v]) => (now[k as keyof typeof now] ?? null) === (v ?? null));
}

/** Whether the Ramp app and entity a sync ran with are still the saved ones (plaintext columns). */
async function sameRampSource(db: TenantDb, clientId: string, entityId: string | null): Promise<boolean> {
  const now = await db.workspaceSettings.findFirst({ select: { rampClientId: true, rampEntityId: true } });
  return now?.rampClientId === clientId && (now?.rampEntityId ?? null) === (entityId ?? null);
}

/**
 * The stored reported balances with these merged in, by ledger account id
 * (lib/reconcile.ts), and without the accounts in `gone`: ones the bank no
 * longer reports a figure for.
 */
async function withReported(db: TenantDb, reported: ReportedBalance[], gone: string[] = []): Promise<Prisma.InputJsonValue> {
  const row = await db.workspaceSettings.findFirst({ select: { reportedBalances: true } });
  const current = (row?.reportedBalances ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  for (const id of gone) delete next[id];
  for (const r of reported) next[r.accountId] = { cents: r.cents, currency: r.currency, asOf: r.asOf };
  return next as Prisma.InputJsonValue;
}

/**
 * The reported balances without `target`'s accounts, for its disconnect: no
 * sync will refresh them, and the reconciliation would go on comparing the
 * books with the bank's figure on the day it was cut off (R-L36).
 */
export async function reportedWithout(db: TenantDb, target: SyncTarget): Promise<{ reportedBalances?: Prisma.InputJsonValue }> {
  const row = await db.workspaceSettings.findFirst({ select: { reportedBalances: true } });
  const current = (row?.reportedBalances ?? {}) as Record<string, unknown>;
  const accounts = await db.account.findMany({
    where: { id: { in: Object.keys(current) } },
    select: { id: true, code: true, name: true, type: true, isCash: true },
  });
  // SimpleFIN's accounts are the ones its links name, whatever their codes.
  const linked =
    target === "simplefin"
      ? new Set(Object.values(readLinks((await db.workspaceSettings.findFirst({ select: { simplefinAccounts: true } }))?.simplefinAccounts)).map((l) => l.accountId))
      : null;
  const gone = new Set(accounts.filter((a) => (linked ? linked.has(a.id) : bankOfAccount(a.code, a) === target)).map((a) => a.id));
  if (gone.size === 0) return {};
  return { reportedBalances: Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id))) as Prisma.InputJsonValue };
}

/**
 * A bank's disconnect: its credential and cursor cleared (`cleared`) and its
 * reported balances taken out, read and written with the row held, so a sync
 * recording another bank's balance at the same moment isn't written over, nor
 * this bank's put back.
 */
export async function disconnectBank(
  db: WorkspaceDb,
  target: SyncTarget,
  cleared: Partial<Record<SecretField | "meowEntityId" | "wiseProfileId" | "rampClientId" | "rampEntityId" | `${SyncTarget}LastSyncAt`, null>>
): Promise<void> {
  await ensureWorkspaceSettings(db);
  await db.$tx(async (tx) => {
    await oneAtATime(tx);
    await tx.workspaceSettings.updateMany({ data: { ...cleared, ...(await reportedWithout(tx, target)) } });
  });
}

/**
 * A sync's errors as one sentence for a person, or null when there were none.
 * A refused credential is said plainly — that is the failure that needs an
 * owner, and the bank's own words for it ("401 Unauthorized on /v2/…") are
 * not for them; anything else keeps its first message and a count.
 */
export function syncProblem(errors: string[]): string | null {
  if (errors.length === 0) return null;
  // An HTTP status on a request ("401 Unauthorized on /v2/…", "(401 on /accounts)"
  // — every bank client's refusal reads so, lib/http.ts), not a 401 or a
  // "forbidden" in a row's words: a "$401.00" payment, a 401(k), Mercury's
  // changed-row notes, which carry descriptions and amounts.
  const refused = (e: string) => /\b(401|403)\b(\s+\w+)?\s+on\s+\//.test(e);
  // Brex's pending charges need a scope of their own: a token without it
  // still syncs every settled row, so that is not "refused credentials".
  const pendingOnly = (e: string) => e.startsWith("pending card expenses:");
  if (errors.some((e) => refused(e) && !pendingOnly(e))) {
    return "The bank refused the saved credentials — an owner needs to update them on Integrations.";
  }
  if (errors.every((e) => pendingOnly(e) && refused(e))) {
    return "This Brex token can't see pending card charges, so they show once they settle. Settled transactions sync as usual.";
  }
  const first = errors[0].length > 240 ? `${errors[0].slice(0, 240)}…` : errors[0];
  return errors.length === 1 ? first : `${first} (and ${errors.length - 1} more)`;
}

// One sync per workspace at a time, across every process that might run one:
// the web task (two of them during a deploy), the cron route, the MCP tool and
// the ops scripts. The lease is WorkspaceSettings.syncingSince, claimed with a
// conditional UPDATE; one older than LEASE_MINUTES belongs to a sync that died
// (a Spot reclaim mid-run) and is taken over (S43, M18). A live sync renews it
// every RENEW_MINUTES, so a first import of years of history that outlasts
// LEASE_MINUTES keeps it; and it is released only while it is still this
// sync's — its value is the token — so one that lost it to a takeover doesn't
// clear the new holder's (R-M31).
//
// Amplify cuts off whatever outlasts its two minutes (docs/amplify.md), so
// there a sync that died is ordinary, and the company waits for its lease: a
// short one, renewed often enough that a live sync still keeps it.
const LEASE_MINUTES = onAmplify() ? 3 : 15;
const RENEW_MINUTES = onAmplify() ? 1 : 5;

type Locked<T> = { busy: true } | { busy: false; value: T };

/** `renewMs`: how often the lease is renewed; the verify script shortens it. */
export async function withSyncLock<T>(
  db: WorkspaceDb,
  fn: () => Promise<T>,
  renewMs = RENEW_MINUTES * 60_000
): Promise<Locked<T>> {
  await ensureWorkspaceSettings(db);
  // Compared as text: the column's own rendering, exact, where a Date round
  // trip goes through the session's time zone.
  const claimed = await db.$queryRaw<Array<{ token: string }>>`
    UPDATE "WorkspaceSettings" SET "syncingSince" = now()
    WHERE "workspaceId" = current_workspace_id()
      AND ("syncingSince" IS NULL OR "syncingSince" < now() - make_interval(mins => ${LEASE_MINUTES}::int))
    RETURNING "syncingSince"::text AS token
  `;
  if (claimed.length !== 1) return { busy: true };
  let token: string | null = claimed[0].token;
  let renewing: Promise<void> = Promise.resolve();
  const renew = setInterval(() => {
    renewing = renewing.then(async () => {
      if (token === null) return;
      const held = await db.$queryRaw<Array<{ token: string }>>`
        UPDATE "WorkspaceSettings" SET "syncingSince" = now()
        WHERE "workspaceId" = current_workspace_id() AND "syncingSince"::text = ${token}
        RETURNING "syncingSince"::text AS token
      `.catch((e) => {
        console.error("[sync] renewing the lease:", e);
        return [{ token }];
      });
      if (held.length === 1) token = held[0].token;
      else {
        console.error("[sync] the lease was taken over while this sync ran");
        token = null;
      }
    });
  }, renewMs);
  renew.unref?.();
  try {
    return { busy: false, value: await fn() };
  } finally {
    clearInterval(renew);
    await renewing;
    if (token !== null) {
      // The moment it finished goes with the release: a page waiting on this
      // sync knows it is done whichever banks it ran, and whether any rested.
      await db.$executeRaw`UPDATE "WorkspaceSettings" SET "syncingSince" = NULL, "syncFinishedAt" = now() WHERE "workspaceId" = current_workspace_id() AND "syncingSince"::text = ${token}`.catch((e) =>
        console.error("[sync] releasing the lease:", e)
      );
    }
  }
}

/** When a sync of this workspace started, if one is running (a live lease); null otherwise. */
export function syncingSince(s: { syncingSince: Date | null }): Date | null {
  if (!s.syncingSince) return null;
  return Date.now() - s.syncingSince.getTime() < LEASE_MINUTES * 60_000 ? s.syncingSince : null;
}

/**
 * Waits for `work` up to `ms`, then lets it carry on alone. A first sync of a
 * year of history runs for minutes, and the load balancer drops a request
 * idle for 60 s, which turned the first thing a new customer saw into "That
 * didn't go through" (S21). The caller answers "still importing" instead, and
 * the page shows the lease until it's done. The caller hands the work to
 * after(), which keeps the process alive for it: a container for as long as it
 * takes, Amplify for about two minutes in all (docs/amplify.md). Work cut off
 * there is safe to run again: rows already in are skipped.
 */
export async function withinBudget<T>(
  work: Promise<T>,
  ms = 40_000
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<"slow">((resolve) => {
    timer = setTimeout(() => resolve("slow"), ms);
  });
  const first = await Promise.race([work.then((value) => ({ value })), slow]);
  clearTimeout(timer);
  if (first === "slow") {
    work.catch((e) => console.error("[sync] in the background:", e));
    return { done: false };
  }
  return { done: true, value: first.value };
}

/**
 * After the feeds. First the transfers between the company's own banks are
 * paired — before categorising, because a paired transfer has no category
 * line to categorise. Then anything still uncategorised gets another look: a
 * rule learned since the last sync, a teammate added since, a vendor the
 * table gained since — all apply to old transactions too, not just new ones.
 * Then what is recurring and has fallen due is booked (lib/recurring.ts), the
 * loan payments, those among them, are split into principal and interest
 * (lib/loans.ts), and the months of depreciation that have passed are booked
 * (lib/assets.ts): no bank line asks for those, but a sync is what happens
 * every day.
 */
export async function finishSync(
  db: WorkspaceDb
): Promise<{ recategorized: number; transfersPaired: number; recurringBooked: number; loanPaymentsSplit: number; depreciationBooked: number }> {
  const mercury = await pairMercuryInternalTransfers(db);
  const { paired } = await autoMatchTransfers(db);
  const { recategorized } = await recategorizeUncategorized(db);
  const recurring = await bookRecurring(db);
  const loans = await splitLoanPayments(db);
  const { booked } = await bookDepreciation(db);
  return { recategorized, transfersPaired: mercury.paired + paired, recurringBooked: recurring.booked, loanPaymentsSplit: loans.split, depreciationBooked: booked };
}

/**
 * Whether a company has something for finishSync to book on its own day, bank
 * or no bank: something recurring, or an asset still losing value.
 */
export async function booksBySchedule(db: WorkspaceDb): Promise<boolean> {
  if (await db.recurringEntry.count({ where: { auto: true }, take: 1 })) return true;
  return (await db.fixedAsset.count({ where: { disposedOn: null, method: "STRAIGHT_LINE" }, take: 1 })) > 0;
}

export const ALREADY_SYNCING = "A sync is already running for this company — give it a moment.";

const NOT_CONNECTED: Record<SyncTarget, string> = {
  brex: "Connect Brex first.",
  meow: "Connect Meow first.",
  wise: "Connect Wise first.",
  ramp: "Connect Ramp first.",
  mercury: "Connect Mercury first.",
  simplefin: "Connect SimpleFIN first.",
};

/** One bank, then the post-sync pass — the Sync button on its card, and the MCP tool. */
export async function syncOne(
  db: WorkspaceDb,
  target: SyncTarget
): Promise<{ ok: true; result: SyncSummary } | { ok: false; error: string }> {
  try {
    const outcome = await withSyncLock(db, async () => {
      const result = await syncProvider(db, target, await workspaceSettings(db));
      if (!result) return null;
      // The rows are booked and the cursor moved; a failure in the pass after
      // them is said beside the result rather than replacing it (A3-22), as
      // syncAllProviders does.
      try {
        const done = await finishSync(db);
        result.recategorized = done.recategorized;
        result.transfersPaired = done.transfersPaired;
      } catch (e) {
        result.finishError = publicMessage(e, "[sync]");
      }
      return result;
    });
    if (outcome.busy) return { ok: false, error: ALREADY_SYNCING };
    if (outcome.value === null) return { ok: false, error: NOT_CONNECTED[target] };
    return { ok: true, result: outcome.value };
  } catch (e) {
    return fail(e);
  }
}

/** Whether any bank is connected, asked of the columns without reading them: no token is decrypted for a company with none. */
export async function anyBankConnected(db: WorkspaceDb): Promise<boolean> {
  const n = await db.workspaceSettings.count({
    where: {
      OR: [
        { brexUserToken: { not: null } },
        { meowApiKey: { not: null } },
        { wiseApiToken: { not: null } },
        { rampClientSecret: { not: null } },
        { mercuryApiToken: { not: null } },
        { simplefinAccessUrl: { not: null } },
      ],
    },
  });
  return n > 0;
}

const NONE_CONNECTED = "No connections to sync. Connect a provider first.";

/** Every connected bank — "Sync all". Refuses when none is connected. */
export async function syncEverything(
  db: WorkspaceDb
): Promise<{ ok: true; result: SyncAllResult } | { ok: false; error: string }> {
  try {
    // Before the pass: it books what is due with no bank at all, and a refusal has to mean nothing was written.
    if (!(await anyBankConnected(db))) return { ok: false, error: NONE_CONNECTED };
    const locked = await withSyncLock(db, () => syncAllProviders(db));
    if (locked.busy) return { ok: false, error: ALREADY_SYNCING };
    if (locked.value.ran.length === 0 && locked.value.failed.length === 0) {
      return { ok: false, error: NONE_CONNECTED };
    }
    return { ok: true, result: locked.value };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Every connected provider, in turn.
 *
 * Sequential, deliberately. syncWise allocates chart-of-accounts codes from a
 * shared band — running these concurrently is the exact contention its
 * retry-on-collision path exists to survive, not something to invite.
 *
 * `failed` is for a provider that throws outright. In practice every sync
 * catches its own vendor errors and hands them back in `errors[]`, so a dead
 * token lands in `ran`, not here — this catch is for the layer underneath
 * them (the database write, say). One provider's infrastructure failure still
 * can't abort the others.
 *
 * The settings are read again before each provider: a first import can run
 * for minutes, and a bank disconnected (or reconnected) meanwhile must not be
 * synced with the token it had when this started. Call it holding the lease.
 */
export async function syncAllProviders(db: WorkspaceDb): Promise<SyncAllResult> {
  const out: SyncAllResult = { ran: [], failed: [], skipped: [], recategorized: 0, transfersPaired: 0 };
  // The first read throws as it always did (a token the key can't open is
  // the whole sync's failure); the later ones are each provider's own.
  let first: WorkspaceSettingsRow | null = await workspaceSettings(db);
  for (const target of SYNC_ORDER) {
    try {
      const s = first ?? (await workspaceSettings(db));
      first = null;
      const result = await syncProvider(db, target, s);
      if (result) out.ran.push({ target, result });
      else out.skipped.push(target);
    } catch (e) {
      // Infrastructure underneath the feed (a database write, a key that can't
      // open a token): the person gets a sentence, the log gets the error.
      out.failed.push({ target, error: publicMessage(e, "[sync]") });
    }
  }
  // With no bank, or none that answered, there is still what is recurring and due.
  try {
    const done = await finishSync(db);
    out.recategorized = done.recategorized;
    out.transfersPaired = done.transfersPaired;
  } catch (e) {
    // The feeds are booked; only the pairing/recategorising pass failed.
    // Say so rather than turning a finished sync into a blank error (M13).
    out.finishError = publicMessage(e, "[sync]");
  }
  return out;
}
