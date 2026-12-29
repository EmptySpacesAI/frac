import { createHash, randomBytes } from "node:crypto";
import { systemDb, workspaceDb, type WorkspaceDb } from "@/lib/db";
import type { Role } from "@/lib/roles";
import { BRAND } from "@/lib/brand";
import { addressBucket } from "@/lib/oauthHttp";
import { slidingWindow } from "@/lib/slidingWindow";

// Bearer tokens for the MCP endpoint — how a member's AI assistant gets into
// one workspace's books without a browser session. See docs/mcp.md.
//
//  - A token is one member's, for one workspace. It can do what they can, no
//    more: their membership and role are re-read on every request, exactly as
//    requireWorkspace() does for a cookie, so removing someone (or disabling
//    them) ends their tokens on the next call.
//  - `access` caps it further: READ sees the books, WRITE also changes them.
//  - The secret is 32 random bytes, shown once. Only its SHA-256 is stored —
//    a fast hash is enough for a secret with that much entropy — so neither
//    the database nor the nightly dump can be replayed against the endpoint.
//  - An app that connected by OAuth (lib/oauth.ts) holds a row here too, with
//    a short-lived access token that its refresh token renews. Everything
//    below treats it like any other token.

export const API_TOKEN_ACCESS = ["READ", "WRITE"] as const;
export type ApiTokenAccess = (typeof API_TOKEN_ACCESS)[number];

// Recognisable in a log or a leaked-secret scan. OAuth access tokens carry it
// too: the endpoint accepts both kinds the same way.
const TOKEN_PREFIX = "rbk_";

export function hashToken(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** A new bearer secret: the prefix and 32 random bytes. */
export function newTokenSecret(prefix = TOKEN_PREFIX): string {
  return prefix + randomBytes(32).toString("base64url");
}

type ApiTokenRow = {
  id: string;
  name: string;
  access: ApiTokenAccess;
  lastFour: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  /** OAuth: the connection lapses unless the app refreshes it before this. Null for a pasted token. */
  oauth: { lapsesAt: Date | null } | null;
  owner: { userId: string; email: string; name: string };
};

/**
 * When a connection stops working: a pasted token at its expiry; an app
 * connected by OAuth when its refresh token lapses — its access token lives an
 * hour and is renewed as it's used. One rule for the MCP page, the setup
 * checklist and the listing (D5-10).
 */
export function connectionEndsAt(t: Pick<ApiTokenRow, "expiresAt" | "oauth">): Date | null {
  return t.oauth ? t.oauth.lapsesAt : t.expiresAt;
}

export function isLiveConnection(t: Pick<ApiTokenRow, "expiresAt" | "oauth">, now = new Date()): boolean {
  const ends = connectionEndsAt(t);
  return ends === null || ends.getTime() > now.getTime();
}

/** The same rule as a query, for counting live connections. */
export function liveConnectionWhere(now = new Date()) {
  return {
    OR: [
      { clientId: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      { clientId: { not: null }, OR: [{ refreshExpiresAt: null }, { refreshExpiresAt: { gt: now } }] },
    ],
  };
}

const ROW_SELECT = {
  id: true,
  name: true,
  access: true,
  lastFour: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  clientId: true,
  refreshExpiresAt: true,
  user: { select: { id: true, email: true, name: true } },
} as const;

/**
 * Makes a token for `userId` in `workspaceId` and returns the secret — the
 * only time it exists outside the caller's clipboard. The caller has already
 * established that the user is a member (requireRenderedWorkspace).
 */
export async function createApiToken(input: {
  userId: string;
  workspaceId: string;
  name: string;
  access: ApiTokenAccess;
  expiresAt: Date | null;
}): Promise<{ id: string; secret: string }> {
  const secret = newTokenSecret();
  const row = await systemDb.apiToken.create({
    data: {
      userId: input.userId,
      workspaceId: input.workspaceId,
      name: input.name,
      access: input.access,
      expiresAt: input.expiresAt,
      tokenHash: hashToken(secret),
      lastFour: secret.slice(-4),
    },
    select: { id: true },
  });
  return { id: row.id, secret };
}

/**
 * The workspace's tokens, newest first. An owner sees everyone's — an AI with
 * a key to the company's books is the company's business; a member sees
 * their own.
 */
export async function listApiTokens(
  workspaceId: string,
  viewer: { userId: string; role: Role }
): Promise<ApiTokenRow[]> {
  const rows = await systemDb.apiToken.findMany({
    where: { workspaceId, ...(viewer.role === "OWNER" ? {} : { userId: viewer.userId }) },
    orderBy: { createdAt: "desc" },
    select: ROW_SELECT,
  });
  return rows.map(({ user, access, clientId, refreshExpiresAt, ...r }) => ({
    ...r,
    access: access as ApiTokenAccess,
    oauth: clientId ? { lapsesAt: refreshExpiresAt } : null,
    owner: { userId: user.id, email: user.email, name: user.name },
  }));
}

/** Revokes by deleting, like signing out deletes a Session. Owners can revoke anyone's. */
export async function revokeApiToken(
  workspaceId: string,
  id: string,
  viewer: { userId: string; role: Role }
): Promise<boolean> {
  const r = await systemDb.apiToken.deleteMany({
    where: { id, workspaceId, ...(viewer.role === "OWNER" ? {} : { userId: viewer.userId }) },
  });
  return r.count > 0;
}

/** Who a valid token is, and what it may touch. */
export type ApiTokenContext = {
  tokenId: string;
  /** The token's name, or the OAuth app's — who the activity log says made a change. */
  tokenName: string;
  userId: string;
  email: string;
  /** The person's name, for the activity log. */
  userName: string;
  workspace: { id: string; name: string; slug: string };
  role: Role;
  access: ApiTokenAccess;
  db: WorkspaceDb;
};

// lastUsedAt is for the person reading the list, not an audit log: once a
// minute is plenty, and it keeps a chatty assistant from writing a row per call.
const TOUCH_EVERY_MS = 60_000;

/**
 * The context behind `Authorization: Bearer <secret>`, or why there is none.
 * The reasons are safe to return to the caller: reaching any of them past
 * "unknown" takes the secret itself.
 */
export async function authenticateApiToken(
  secret: string,
  /** The client's address (lib/oauthHttp.ts → clientIp): made-up tokens from it are counted. */
  from: string | null = null
): Promise<{ ok: true; ctx: ApiTokenContext } | { ok: false; error: string; limited?: true }> {
  // Every guess costs a hash and a lookup, and the per-token limits start only
  // once a token is known: so many unknown ones from one address, and the next
  // minute is refused before the database is asked, a real token from there too.
  const bucket = from ? addressBucket(from) : null;
  if (bucket) {
    // Is there room, counting nothing: only an unknown token is counted.
    if (!wrongTokens.take(bucket)) return { ok: false, limited: true, error: "Too many unknown tokens from here. Wait a minute and try again." };
    wrongTokens.refund(bucket);
  }
  const { known, ...r } = await lookUp(secret);
  // A token that was found and then refused (expired, its owner disabled or
  // removed) is not a guess: its holder had a real one. A hosted assistant
  // calls for many customers from a few addresses, and each of their access
  // tokens expires hourly; counted, thirty of those in a minute shut out every
  // customer behind that address.
  if (!r.ok && !known && bucket) wrongTokens.take(bucket);
  return r;
}

/** Unknown tokens an address may present in a minute. */
export const WRONG_TOKENS_PER_MINUTE = 30;
const wrongTokens = slidingWindow(WRONG_TOKENS_PER_MINUTE, 60_000);

/** `known`: the secret named a row here, whatever came of it. */
async function lookUp(
  secret: string
): Promise<{ ok: true; known: true; ctx: ApiTokenContext } | { ok: false; known: boolean; error: string }> {
  if (!secret.startsWith(TOKEN_PREFIX)) return { ok: false, known: false, error: "Unknown token." };
  const now = new Date();
  const token = await systemDb.apiToken.findUnique({
    where: { tokenHash: hashToken(secret) },
    select: {
      id: true,
      name: true,
      access: true,
      expiresAt: true,
      lastUsedAt: true,
      clientId: true,
      client: { select: { name: true } },
      user: { select: { id: true, email: true, name: true, isDisabled: true } },
      workspace: { select: { id: true, name: true, slug: true } },
    },
  });
  if (!token) return { ok: false, known: false, error: "Unknown token — it may have been revoked." };
  if (token.expiresAt && token.expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      known: true,
      error: token.clientId
        ? "The access token has expired. Use the refresh token for a new one."
        : `This token has expired. Create a new one on ${BRAND.name}'s MCP page.`,
    };
  }
  if (token.user.isDisabled) return { ok: false, known: true, error: "This account is disabled." };
  const membership = await systemDb.membership.findUnique({
    where: { userId_workspaceId: { userId: token.user.id, workspaceId: token.workspace.id } },
    select: { role: true },
  });
  if (!membership) {
    return { ok: false, known: true, error: `The token's owner is no longer a member of ${token.workspace.name}.` };
  }

  if (!token.lastUsedAt || now.getTime() - token.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
    // Bookkeeping, not a gate: a failed stamp must not fail the request.
    await systemDb.apiToken
      .updateMany({ where: { id: token.id }, data: { lastUsedAt: now } })
      .catch((e) => console.error("[apiTokens] lastUsedAt:", e));
  }

  return {
    ok: true,
    known: true,
    ctx: {
      tokenId: token.id,
      tokenName: token.client?.name ?? token.name,
      userId: token.user.id,
      email: token.user.email,
      userName: token.user.name,
      workspace: token.workspace,
      role: membership.role as Role,
      // A viewer's token only reads, whatever it was made with — the role
      // is re-read here on every request, so a demotion bites at once (S88).
      access: membership.role === "VIEWER" ? "READ" : (token.access as ApiTokenAccess),
      db: workspaceDb(token.workspace.id),
    },
  };
}
