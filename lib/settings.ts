import { cache } from "react";
import { fiscalMonth } from "@/lib/fiscalYear";
import type { Prisma } from "@prisma/client";
import { systemDb, type TenantDb, type WorkspaceDb } from "@/lib/db";
import { Refused } from "@/lib/result";
import { dataKey, decryptSecret, encryptSecret } from "@/lib/crypto";
import { DEFAULT_TIME_ZONE, isTimeZone } from "@/lib/period";
import { BRAND } from "@/lib/brand";

// A workspace's bank connections, sync timestamps and books lock — one row per
// workspace, created with the workspace (lib/workspaces.ts) and topped up by the
// seed. Reads are reads: this used to be an upsert, which took a row lock, left
// a dead tuple and bumped updatedAt on every page view (deep review M38).
//
// The tokens and the Ramp secret are encrypted here, at the boundary (H13): every reader
// goes through workspaceSettings() and gets plaintext; every writer goes
// through updateWorkspaceSettings() and stores ciphertext when BOOKS_DATA_KEY
// is set. lib/crypto.ts has the format and the no-key behaviour.

export type WorkspaceSettingsRow = Prisma.WorkspaceSettingsGetPayload<Record<string, never>>;

export const SECRET_FIELDS = ["brexUserToken", "meowApiKey", "wiseApiToken", "rampClientSecret", "mercuryApiToken", "simplefinAccessUrl"] as const;
export type SecretField = (typeof SECRET_FIELDS)[number];

/** What a token's ciphertext is bound to: its company and its field (lib/crypto.ts). */
const sealedAt = (workspaceId: string, field: SecretField) => `${workspaceId}:${field}`;

function revealed(row: WorkspaceSettingsRow): WorkspaceSettingsRow {
  const out = { ...row };
  for (const f of SECRET_FIELDS) {
    const v = row[f];
    if (v) out[f] = decryptSecret(v, sealedAt(row.workspaceId, f));
  }
  return out;
}

/**
 * The row, created if a workspace somehow has none, with its tokens in
 * plaintext. Takes a TenantDb so it works inside a $tx as well: row-level
 * security scopes the read, so no workspaceId is needed.
 */
export async function workspaceSettings(db: TenantDb): Promise<WorkspaceSettingsRow> {
  const found = await db.workspaceSettings.findFirst();
  if (found) return revealed(found);
  // Two first-readers racing both try the create; the loser re-reads.
  try {
    return revealed(await db.workspaceSettings.create({ data: {} }));
  } catch (e) {
    const again = await db.workspaceSettings.findFirst();
    if (again) return revealed(again);
    throw e;
  }
}

/**
 * The row for showing, not using: each token decrypted if it can be, and
 * named in `unreadable` if it can't (a rotated or missing BOOKS_DATA_KEY, a
 * restored dump). Integrations reads this, so a token the key can't open is
 * a row saying "update the credentials" rather than a page that throws on
 * the one screen where they can be re-entered (sweep S59).
 */
export async function workspaceSettingsForDisplay(
  db: TenantDb
): Promise<{ row: WorkspaceSettingsRow; unreadable: SecretField[] }> {
  const found = (await db.workspaceSettings.findFirst()) ?? (await workspaceSettingsRowCreated(db));
  const row = { ...found };
  const unreadable: SecretField[] = [];
  for (const f of SECRET_FIELDS) {
    const v = found[f];
    if (!v) continue;
    try {
      row[f] = decryptSecret(v, sealedAt(found.workspaceId, f));
    } catch {
      unreadable.push(f);
    }
  }
  return { row, unreadable };
}

async function workspaceSettingsRowCreated(db: TenantDb): Promise<WorkspaceSettingsRow> {
  try {
    return await db.workspaceSettings.create({ data: {} });
  } catch (e) {
    const again = await db.workspaceSettings.findFirst();
    if (again) return again;
    throw e;
  }
}

/**
 * Makes sure the row exists, without reading what is in it. For the seed,
 * which runs in the `migrate` container — that container has no
 * BOOKS_DATA_KEY on purpose, and workspaceSettings() above would throw on the
 * first encrypted token (it did: the 2026-09-30 deploy after the tokens were
 * encrypted failed in the seed and left the app container unstarted).
 */
export async function ensureWorkspaceSettings(db: TenantDb): Promise<void> {
  const found = await db.workspaceSettings.findFirst({ select: { workspaceId: true } });
  if (found) return;
  try {
    await db.workspaceSettings.create({ data: {}, select: { workspaceId: true } });
  } catch (e) {
    if (!(await db.workspaceSettings.findFirst({ select: { workspaceId: true } }))) throw e;
  }
}

/**
 * What a page asks of the company's settings, none of it secret, in one read
 * of the row: its time zone, its fiscal year, what kind of business it is and
 * whether AI is on. No token is selected, so none is decrypted and the row
 * may go to the browser.
 *
 * Read once per page render: the layout, the page and the report it draws
 * each ask for one column or another (requireWorkspace hands them all the
 * same `db`, which is the key), and a column at a time that was a query each.
 * Outside a render — a server action, a sync, a script — React's cache()
 * keeps nothing, and every call reads.
 */
export const companyBasics = cache((db: TenantDb) =>
  db.workspaceSettings.findFirst({
    select: { timeZone: true, fiscalYearStartMonth: true, entityType: true, industry: true, aiEnabled: true },
  })
);

/** The company's time zone (S36). A value the runtime doesn't know falls back to the default. */
export async function companyTimeZone(db: TenantDb): Promise<string> {
  const row = await companyBasics(db);
  return row && isTimeZone(row.timeZone) ? row.timeZone : DEFAULT_TIME_ZONE;
}

/** The month the company's fiscal year starts in, 1 to 12 (Settings; lib/fiscalYear.ts). */
export async function fiscalStartMonth(db: TenantDb): Promise<number> {
  return fiscalMonth((await companyBasics(db))?.fiscalYearStartMonth);
}

/** Whether an owner has turned the AI features on (Settings). lib/ai/config.ts asks for the server's key too. */
export async function aiTurnedOn(db: TenantDb): Promise<boolean> {
  return (await companyBasics(db))?.aiEnabled ?? false;
}

type SettingsPatch = Omit<Prisma.WorkspaceSettingsUncheckedCreateInput, "workspaceId">;

let auroraAnswer: Promise<boolean> | null = null;

/**
 * Whether the app's database is Aurora: production's, or production's through
 * a tunnel from a laptop. Asked once.
 */
function onAurora(): Promise<boolean> {
  auroraAnswer ??= systemDb.$queryRaw<Array<{ aurora: boolean }>>`SELECT to_regproc('aurora_version') IS NOT NULL AS aurora`
    .then(([row]) => row?.aurora !== false)
    .catch((e) => {
      auroraAnswer = null;
      throw e;
    });
  return auroraAnswer;
}

export async function updateWorkspaceSettings(db: WorkspaceDb, data: SettingsPatch) {
  // Production has a key (SSM /factor/BOOKS_DATA_KEY); a task started without
  // it must not quietly store a bank token in the clear (D1-12) — nor must a
  // laptop's dev server pointed at production's database, which isn't
  // NODE_ENV=production (R-L108). Only these: an assistant's OAuth refresh
  // bookkeeping (lib/oauth.ts) carries on. A refusal in words, for the action
  // to show, not "check your connection" (R-L96).
  if (
    !dataKey() &&
    SECRET_FIELDS.some((f) => typeof data[f as SecretField] === "string" && data[f as SecretField]) &&
    (process.env.NODE_ENV === "production" || (await onAurora()))
  ) {
    console.error("[settings] BOOKS_DATA_KEY is not set — refusing to store a bank credential unencrypted.");
    throw new Refused(`${BRAND.name} can't store bank credentials safely right now, so nothing was saved. Try again later, or write to us.`);
  }
  const sealed: SettingsPatch = { ...data };
  for (const f of SECRET_FIELDS) {
    const v = data[f as SecretField];
    if (typeof v === "string" && v) sealed[f as SecretField] = encryptSecret(v, sealedAt(db.workspaceId, f as SecretField));
  }
  return db.workspaceSettings.upsert({
    where: { workspaceId: db.workspaceId },
    update: sealed,
    create: { ...sealed, workspaceId: db.workspaceId },
  });
}

/**
 * Whether Mercury feeds this company's 1070: connected, or its rows already
 * in the books. Until then the seeded "1070 Mercury Checking" is a bank like
 * any other — statements import onto it and rules may point at it — and the
 * feed takes over from the day after its last statement row
 * (lib/syncMercury.ts). lib/accounts.ts → isFeedBank, bankOfAccount.
 */
export async function mercuryIsLive(db: TenantDb): Promise<boolean> {
  const s = await db.workspaceSettings.findFirst({ select: { mercuryApiToken: true } });
  if (s?.mercuryApiToken) return true;
  return (await db.transaction.count({ where: { source: "MERCURY_CHECKING" }, take: 1 })) > 0;
}
