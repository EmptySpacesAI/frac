import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { systemDb } from "@/lib/db";

// A link to attach a file to one transaction, for when an assistant can't
// carry the file itself (sweep S73, A2-11): a model can't emit a 200 KB PDF as
// base64, and claude.ai never hands it the bytes of an upload anyway. The
// assistant asks for a link (get_upload_link) and gives it to the person,
// who opens it and picks the file. Signed, not stored: the workspace, the
// transaction, who asked, through which connection, and when it lapses,
// under an HMAC of BETTER_AUTH_SECRET. Thirty minutes, and one file: a link
// pasted in a chat transcript is a bearer credential, so it is spent by the
// upload it was made for (UploadLinkUse), and dies with the connection that
// asked for it (R-L15).

export const UPLOAD_LINK_MINUTES = 30;

// k: the ApiToken the assistant called with — required, so revoking the
// connection kills its links (R-L15).
type Claim = { w: string; t: string; u: string; e: number; k: string };

function key(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is not set.");
  return secret;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const sign = (body: string) => createHmac("sha256", key()).update(`upload:${body}`).digest("base64url");
// What UploadLinkUse keeps of a link: never the link itself.
const useId = (token: string) => createHash("sha256").update(token.split(".")[1] ?? "").digest("hex");

export function makeUploadToken(claim: { workspaceId: string; transactionId: string; userId: string; tokenId: string }): string {
  const body = b64(
    JSON.stringify({
      w: claim.workspaceId,
      t: claim.transactionId,
      u: claim.userId,
      e: Math.floor(Date.now() / 1000) + UPLOAD_LINK_MINUTES * 60,
      k: claim.tokenId,
    } satisfies Claim)
  );
  return `${body}.${sign(body)}`;
}

/**
 * What a token says, if it is genuine, unexpired and unused, its connection
 * is still there, and its person is still a member who may change the books;
 * else why not, in words for the page.
 */
export async function readUploadToken(
  token: string,
  now = new Date()
): Promise<{ ok: true; workspaceId: string; transactionId: string; userId: string; expiresAt: Date } | { ok: false; error: string }> {
  const parts = token.split(".");
  const [body, sig] = parts;
  if (parts.length !== 2 || !body || !sig) return { ok: false, error: "That link isn't one of ours." };
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, error: "That link isn't one of ours." };
  let claim: Claim;
  try {
    claim = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Claim;
  } catch {
    return { ok: false, error: "That link isn't one of ours." };
  }
  if (!claim.w || !claim.t || !claim.u || !claim.k || typeof claim.e !== "number") return { ok: false, error: "That link isn't one of ours." };
  if (claim.e * 1000 < now.getTime()) return { ok: false, error: "That link has lapsed — ask for a new one." };
  const [member, used, connection] = await Promise.all([
    systemDb.membership.findUnique({
      where: { userId_workspaceId: { userId: claim.u, workspaceId: claim.w } },
      select: { role: true, user: { select: { isDisabled: true } } },
    }),
    systemDb.uploadLinkUse.findUnique({ where: { id: useId(token) }, select: { id: true } }),
    systemDb.apiToken.findUnique({ where: { id: claim.k }, select: { id: true } }),
  ]);
  if (used) return { ok: false, error: "That link has been used — ask for a new one to attach another file." };
  if (!connection) return { ok: false, error: "The assistant that asked for this link has been disconnected — ask for a new one." };
  if (!member || member.user.isDisabled || member.role === "VIEWER") {
    return { ok: false, error: "Whoever asked for this link can no longer change these books." };
  }
  return { ok: true, workspaceId: claim.w, transactionId: claim.t, userId: claim.u, expiresAt: new Date(claim.e * 1000) };
}

/**
 * Spends a link before its file is attached: false when another upload got
 * there first. The primary key decides a race between two.
 */
export async function spendUploadLink(token: string, expiresAt: Date): Promise<boolean> {
  // Spent links that would have lapsed by now: nothing to remember.
  await systemDb.uploadLinkUse.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  try {
    await systemDb.uploadLinkUse.create({ data: { id: useId(token), expiresAt }, select: { id: true } });
    return true;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return false;
    throw e;
  }
}

/** Gives a link back when its file couldn't be attached, so the person can try again. */
export async function unspendUploadLink(token: string): Promise<void> {
  await systemDb.uploadLinkUse.deleteMany({ where: { id: useId(token) } });
}
