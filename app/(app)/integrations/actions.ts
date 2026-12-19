"use server";

import { z } from "zod";
import { after } from "next/server";
import { brex } from "@/lib/brex";
import { meow } from "@/lib/meow";
import { wise } from "@/lib/wise";
import { connectRamp } from "@/lib/syncRamp";
import { connectMercury } from "@/lib/syncMercury";
import { simplefin } from "@/lib/simplefin";
import { saveSimplefinLinks, type SimplefinChoice } from "@/lib/syncSimplefin";
import {
  ALL_TARGETS,
  ALREADY_SYNCING,
  reportedWithout,
  syncEverything,
  syncOne,
  withinBudget,
  type SyncAllResult,
  type SyncSummary,
  type SyncTarget,
} from "@/lib/syncWorkspace";
import type { WorkspaceDb } from "@/lib/db";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, noteWeb } from "@/lib/activity";
import { requireRenderedOwner, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { updateWorkspaceSettings, workspaceSettingsForDisplay } from "@/lib/settings";
import { fail } from "@/lib/result";
import { bookOpeningFromReported } from "@/lib/reconcile";
import { pruneStalePendingCardRows } from "@/lib/sync";

const TokenInput = z.object({
  token: z.string().trim().min(10, "Token looks too short"),
});

const MeowKeyInput = z.object({
  apiKey: z.string().trim().min(10, "API key looks too short"),
  entityId: z.string().trim().optional().or(z.literal("")),
});

const WiseTokenInput = z.object({
  token: z.string().trim().min(10, "Token looks too short"),
  // Optional: resolved from GET /profiles when left blank. Only needed when the
  // token can see several profiles and none is typed BUSINESS.
  profileId: z.string().trim().regex(/^\d*$/, "Profile ID must be numeric").optional().or(z.literal("")),
});

const MercuryTokenInput = z.object({
  token: z.string().trim().min(20, "Token looks too short"),
});

const RampInput = z.object({
  clientId: z.string().trim().min(10, "Client ID looks too short"),
  clientSecret: z.string().trim().min(10, "Client secret looks too short"),
  entityId: z.string().trim().optional().or(z.literal("")),
});

// Every action here acts on "the current workspace" without naming a row, so each
// takes the workspace the page was rendered for — see requireRenderedWorkspace.
//
// Connecting and disconnecting a bank is an owner's call: a member replacing
// the company's Brex token with their own, or disconnecting Wise, is the kind
// of change docs/workspaces.md reserves for owners (M31). Syncing stays open to every
// member — it is read-only and idempotent.
const OWNER_ONLY = "Only an owner can connect or disconnect a bank.";

type CursorKey = "brexUserToken" | "meowApiKey" | "meowEntityId" | "wiseApiToken" | "wiseProfileId";

/**
 * Whether saving these replaces what a bank's sync cursor was measured
 * against: another token, key, entity or profile may reach another account,
 * whose history from before the old cursor no incremental pull would fetch.
 * Its first sync then pulls the whole history; the externalId dedupe makes
 * the overlap with what's booked free. The same ones saved again keep it. A
 * saved token the key can't open stays ciphertext here, so counts as another.
 */
async function replaces(db: WorkspaceDb, saving: Partial<Record<CursorKey, string | null>>): Promise<boolean> {
  const { row } = await workspaceSettingsForDisplay(db);
  return (Object.keys(saving) as CursorKey[]).some((k) => (row[k] ?? null) !== (saving[k] ?? null));
}

// ── Brex ────────────────────────────────────────────────────────────────────

export async function saveBrexToken(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = TokenInput.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid token" };
  }
  const ping = await brex.ping(parsed.data.token);
  if (!ping.ok) return { ok: false, error: ping.error };
  // Saving a token refuses, in words, when it can't be stored encrypted (L96).
  try {
    const reset = await replaces(db, { brexUserToken: parsed.data.token });
    await updateWorkspaceSettings(db, { brexUserToken: parsed.data.token, ...(reset ? { brexLastSyncAt: null } : {}) });
  } catch (e) {
    return fail(e);
  }
  importInBackground(db, "brex");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected Brex", "the token was checked with Brex and saved encrypted");
  return { ok: true };
}

export async function disconnectBrex(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  // The timestamp goes too, so a later reconnect doesn't show a stale "Last sync" (M44).
  await updateWorkspaceSettings(db, { brexUserToken: null, brexLastSyncAt: null, ...(await reportedWithout(db, "brex")) });
  // Pending charges leave with the connection: nothing will ever settle them
  // now, and each would stand beside its settled row. Receipts on them move to
  // the settled charge (S39).
  await pruneStalePendingCardRows(db, { pendingRemoved: 0, errors: [] }, 0);
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected Brex", "its token was deleted; booked transactions stay");
  return { ok: true };
}

// ── Meow ────────────────────────────────────────────────────────────────────

export async function saveMeowKey(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = MeowKeyInput.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  }
  const entityId = parsed.data.entityId || null;
  const ping = await meow.ping(parsed.data.apiKey, entityId);
  if (!ping.ok) return { ok: false, error: ping.error };
  try {
    const reset = await replaces(db, { meowApiKey: parsed.data.apiKey, meowEntityId: entityId });
    await updateWorkspaceSettings(db, {
      meowApiKey: parsed.data.apiKey,
      meowEntityId: entityId,
      ...(reset ? { meowLastSyncAt: null } : {}),
    });
  } catch (e) {
    return fail(e);
  }
  importInBackground(db, "meow");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected Meow", "the key was checked with Meow and saved encrypted");
  return { ok: true };
}

export async function disconnectMeow(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  await updateWorkspaceSettings(db, { meowApiKey: null, meowEntityId: null, meowLastSyncAt: null, ...(await reportedWithout(db, "meow")) });
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected Meow", "its key was deleted; booked transactions stay");
  return { ok: true };
}

// ── Ramp ────────────────────────────────────────────────────────────────────

export async function saveRampCredentials(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = RampInput.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }
  const connected = await connectRamp(db, {
    clientId: parsed.data.clientId,
    clientSecret: parsed.data.clientSecret,
    entityId: parsed.data.entityId || null,
  }).catch(fail);
  if (!connected.ok) return connected;
  importInBackground(db, "ramp");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected Ramp", "the app's credentials were checked with Ramp and the secret saved encrypted");
  return { ok: true };
}

export async function disconnectRamp(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  await updateWorkspaceSettings(db, {
    rampClientId: null,
    rampClientSecret: null,
    rampEntityId: null,
    rampLastSyncAt: null,
    ...(await reportedWithout(db, "ramp")),
  });
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected Ramp", "its credentials were deleted; booked transactions stay");
  return { ok: true };
}

// ── Mercury ─────────────────────────────────────────────────────────────────

export async function saveMercuryToken(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = MercuryTokenInput.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  }
  const connected = await connectMercury(db, parsed.data.token).catch(fail);
  if (!connected.ok) return connected;
  const { org } = connected;
  importInBackground(db, "mercury");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected Mercury", `${org}; the token was checked with Mercury and saved encrypted`);
  return { ok: true };
}

export async function disconnectMercury(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  await updateWorkspaceSettings(db, { mercuryApiToken: null, mercuryLastSyncAt: null, ...(await reportedWithout(db, "mercury")) });
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected Mercury", "its token was deleted; booked transactions stay");
  return { ok: true };
}

// ── Wise ────────────────────────────────────────────────────────────────────

export async function saveWiseToken(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = WiseTokenInput.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  }
  // Resolve the business profile now rather than on every sync, and fail here —
  // while the user is looking at the form — if it can't be determined. This
  // doubles as the token check: resolveProfileId calls GET /profiles, so a bad
  // token (or a 403/SCA response) surfaces with its own message. Pinging first
  // would just be the same request twice.
  let profileId = parsed.data.profileId || null;
  if (profileId) {
    // A typed profile — or the saved one, kept by Update credentials — must
    // be one this token can see. Otherwise the pair saves and only the next
    // sync fails.
    try {
      const profiles = await wise.listProfiles(parsed.data.token);
      if (!profiles.some((p) => String(p.id) === profileId)) {
        const seen = profiles.map((p) => `${p.id}(${p.type ?? "?"})`).join(", ") || "none";
        return { ok: false, error: `This token can't see Wise profile ${profileId}. Profiles it can see: ${seen}.` };
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  } else {
    try {
      profileId = String(await wise.resolveProfileId(parsed.data.token));
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  try {
    const reset = await replaces(db, { wiseApiToken: parsed.data.token, wiseProfileId: profileId });
    await updateWorkspaceSettings(db, {
      wiseApiToken: parsed.data.token,
      wiseProfileId: profileId,
      ...(reset ? { wiseLastSyncAt: null } : {}),
    });
  } catch (e) {
    return fail(e);
  }
  importInBackground(db, "wise");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected Wise", `profile ${profileId}; the token was checked with Wise and saved encrypted`);
  return { ok: true };
}

export async function disconnectWise(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  await updateWorkspaceSettings(db, { wiseApiToken: null, wiseProfileId: null, wiseLastSyncAt: null, ...(await reportedWithout(db, "wise")) });
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected Wise", "its token was deleted; booked transactions stay");
  return { ok: true };
}

// ── SimpleFIN ───────────────────────────────────────────────────────────────

const SimplefinTokenInput = z.object({
  token: z.string().trim().min(20, "Setup token looks too short").max(2000, "That's too long to be a setup token"),
});

/**
 * Claims a setup token and saves the access URL it returns. A token claims
 * once, so there is no checking it first: the claim is the check. The links
 * stay across a new token for the same bridge account, and the first sync
 * lists the accounts for someone to choose from (lib/syncSimplefin.ts).
 */
export async function saveSimplefinToken(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = SimplefinTokenInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the setup token." };
  const claimed = await simplefin.claim(parsed.data.token);
  if (!claimed.ok) return claimed;
  try {
    await updateWorkspaceSettings(db, { simplefinAccessUrl: claimed.accessUrl, simplefinLastSyncAt: null, simplefinLastError: null });
  } catch (e) {
    // The token is spent and the connection wasn't kept: say so, or the next
    // try with the same token reads as "already used" with no reason given.
    const r = fail(e);
    return { ok: false, error: `${r.error} That setup token is used up now: make a new one at SimpleFIN before trying again.` };
  }
  importInBackground(db, "simplefin");
  revalidateBooks();
  await noteWeb(ws.ctx, "Connected SimpleFIN", "the setup token was claimed and the connection saved encrypted");
  return { ok: true };
}

export async function disconnectSimplefin(
  workspaceId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  // The links stay: the days the feed booked are still its own when a
  // statement is imported later, and a reconnect picks up where it was.
  await updateWorkspaceSettings(db, { simplefinAccessUrl: null, simplefinLastSyncAt: null, ...(await reportedWithout(db, "simplefin")) });
  revalidateBooks();
  await noteWeb(ws.ctx, "Disconnected SimpleFIN", "its connection was deleted; booked transactions stay");
  return { ok: true };
}

const SimplefinChoices = z
  .array(
    z.object({
      key: z.string().min(1).max(600),
      choice: z.union([
        z.object({ kind: z.literal("account"), accountId: z.string().min(1).max(100) }),
        z.object({ kind: z.literal("new") }),
        z.object({ kind: z.literal("skip") }),
      ]),
    })
  )
  .min(1)
  .max(200);

/** Which bank account each SimpleFIN account feeds. An owner's call, like the connection. */
export async function saveSimplefinAccounts(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true; linked: number } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = SimplefinChoices.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Choose where each account books." };
  let r: Awaited<ReturnType<typeof saveSimplefinLinks>>;
  try {
    r = await saveSimplefinLinks(db, parsed.data as SimplefinChoice[]);
  } catch (e) {
    return fail(e);
  }
  if (!r.ok) return r;
  if (r.linked > 0) importInBackground(db, "simplefin");
  revalidateBooks();
  await noteWeb(ws.ctx, "Chose SimpleFIN accounts", `${parsed.data.length} ${parsed.data.length === 1 ? "account" : "accounts"} set; ${r.linked} newly importing`);
  return r;
}

// ── Sync ────────────────────────────────────────────────────────────────────

// lib/syncWorkspace.ts has the sequence and the refusals; the MCP tool runs
// the same two functions.

export type { SyncTarget };

/**
 * A freshly saved credential's first import, started at once rather than
 * left for someone to find the Sync button (S21, D7-5): the whole history
 * runs for minutes, so it carries on after the response; the page shows the
 * sync's lease until it's done.
 */
function importInBackground(db: WorkspaceDb, target: SyncTarget) {
  after(async () => {
    // Another sync holding the company's lease (a bank connected a minute
    // ago, or the cron) would refuse this one, and nothing would try again
    // for twelve hours: wait for it, up to the lease's own 15 minutes.
    let r = await syncOne(db, target);
    for (let tries = 0; !r.ok && r.error === ALREADY_SYNCING && tries < 60; tries++) {
      await new Promise((done) => setTimeout(done, 15_000));
      r = await syncOne(db, target);
    }
    if (!r.ok) console.error(`[sync] first import of ${target}:`, r.error);
    revalidateBooks();
  });
}

/** Still importing: answered after the time budget, while the sync carries on. */
export type StillSyncing = { ok: true; background: true };

export async function runSync(
  workspaceId: string,
  target: unknown
): Promise<{ ok: true; background?: false; result: SyncSummary } | StillSyncing | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  // Server-action arguments arrive untyped; anything else used to sync Meow (A3-21).
  const which = ALL_TARGETS.find((t) => t === target);
  if (!which) return { ok: false, error: "Unknown bank." };
  const work = syncOne(ws.ctx.db, which);
  const r = await withinBudget(work);
  if (!r.done) {
    after(async () => {
      await work.catch(() => {});
      revalidateBooks();
    });
    return { ok: true, background: true };
  }
  if (r.value.ok) revalidateBooks();
  return r.value;
}

export async function syncAll(workspaceId: string): Promise<
  { ok: true; background?: false; result: SyncAllResult } | StillSyncing | { ok: false; error: string }
> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const work = syncEverything(ws.ctx.db);
  const r = await withinBudget(work);
  if (!r.done) {
    after(async () => {
      await work.catch(() => {});
      revalidateBooks();
    });
    return { ok: true, background: true };
  }
  if (r.value.ok) revalidateBooks();
  return r.value;
}

// ── Books against the bank ──────────────────────────────────────────────────

/**
 * Books the difference between the bank's reported balance and the books as
 * an opening balance the day before the account's first imported row
 * (lib/reconcile.ts). Any member: it is what Add transaction is for, done
 * from the bank's own figure.
 */
export async function bookOpeningFromBank(
  workspaceId: string,
  accountId: unknown
): Promise<{ ok: true; differenceCents: number } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  if (typeof accountId !== "string" || !accountId) return { ok: false, error: "Pick an account." };
  const r = await bookOpeningFromReported(ws.ctx.db, accountId);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Booked an opening balance", `${await accountLabel(ws.ctx.db, accountId)}, from the bank's own balance`);
  return { ok: true, differenceCents: r.differenceCents };
}
