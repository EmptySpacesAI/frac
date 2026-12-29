import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { systemDb } from "@/lib/db";
import { CREATE_PAGE, EMAIL_MAX_LENGTH, LINK_MINUTES, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, safeNextPath, withNext } from "./constants";
import { askerOf, mayEmail, sendAlreadyHaveAccountEmail, sendCreateAccountEmail } from "./email";
import { recordSignup } from "./referral";

// Creating an account with an email and a password, email first. Better Auth's
// own sign-up (switched off in lib/auth/server.ts) makes the user at once,
// unconfirmed, with a name and password whoever typed the address chose — so
// someone could sign up with your address first and wait for you to confirm
// it. Here nothing is made until the address answers:
//
//   POST /api/auth/sign-up/start  {email, next?}  mails a link to /login/create
//   POST /api/auth/sign-up/finish {token, name, password}  makes the user,
//        confirmed, with that password, and signs them in
//
// An address that already has an account is emailed that instead; the answer
// to the form is the same either way. Both paths are under /sign-up, so Better
// Auth's rate limit for sign-ups covers them. Against another site posting
// here: the bodies are JSON, which a cross-site form can't send — the real
// guard, since Better Auth's origin check skips a request without cookies, as
// a new visitor's is — and, like its own sign-up and sign-in, the Fetch
// Metadata check (formCsrfMiddleware) refuses a cross-site one (R-L12).

export const SIGN_UP_PREFIX = "sign-up:";

/** What every hashed link's identifier starts with (hashedLinkIdentifier). */
export const HASHED_LINK = "hashed:";

/**
 * How an emailed link's token is kept in Verification: hashed, behind
 * `hashed:` and its kind — `sign-up:` or Better Auth's `reset-password:` — so
 * a read of the table, a dump of it say, holds no link that works (R-L7), and
 * a user's set-password links can still be found by kind (R-M2). Better Auth
 * hashes with it on every write and lookup (verification.storeIdentifier in
 * lib/auth/server.ts).
 *
 * The `hashed:` is what makes the hash useless as a token. A lookup that
 * misses, Better Auth retries with the identifier as sent
 * (findVerificationValue and consumeVerificationValue in its internal
 * adapter), and that is always `<kind><what was sent>`. Kept as
 * `reset-password:<hash>`, a row was found by sending its hash; nothing sent
 * makes an identifier that starts with `hashed:`.
 */
export async function hashedLinkIdentifier(identifier: string): Promise<string> {
  const kind = identifier.slice(0, identifier.indexOf(":") + 1);
  return HASHED_LINK + kind + createHash("sha256").update(identifier).digest("base64url");
}

/**
 * A person's name, cleaned: control characters to spaces, invisible format
 * characters (bidi overrides, zero-width spaces) out — but not the joiners
 * ZWNJ and ZWJ, which are part of how Persian and Indic names are spelled.
 * Also what Google's name goes through (lib/auth/server.ts, R-L8).
 */
export function cleanPersonName(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cf}\p{Co}\p{Cn}]/gu, (c) => (c === "\u200c" || c === "\u200d" ? c : ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** A name as typed at sign-up, cleaned; null when empty or over 80. */
function personName(raw: unknown): string | null {
  const name = typeof raw === "string" ? cleanPersonName(raw) : "";
  return name && name.length <= 80 ? name : null;
}

/**
 * A sign-up link's address, while the link is good — for /login/create to
 * show. A plain read: Better Auth's own lookup also sweeps expired rows, which
 * an anonymous page load has no business setting off.
 */
export async function signUpLinkEmail(token: string): Promise<string | null> {
  const row = await systemDb.verification.findFirst({
    where: { identifier: await hashedLinkIdentifier(SIGN_UP_PREFIX + token), expiresAt: { gt: new Date() } },
    select: { value: true },
  });
  return row?.value ?? null;
}

/** The longest `next` carried through a create-account link. */
const NEXT_MAX_LENGTH = 2048;

const start = createAuthEndpoint(
  "/sign-up/start",
  { method: "POST", body: z.object({ email: z.string(), next: z.string().optional() }), use: [formCsrfMiddleware] },
  async (ctx) => {
    const email = ctx.body.email.trim().toLowerCase();
    // The length first: the address is counted, kept for the hour, and written
    // to Verification below (R-C1; the hook in lib/auth/server.ts says the same).
    if (email.length > EMAIL_MAX_LENGTH || !z.string().email().safeParse(email).success) {
      throw APIError.from("BAD_REQUEST", { code: "INVALID_EMAIL", message: "That isn't an email address." });
    }
    // Over the address's or the asker's hourly allowance nothing is written or
    // sent, and the answer is the same.
    if (!mayEmail(email, askerOf(ctx.request ?? (ctx.headers ? { headers: ctx.headers } : undefined)))) {
      return ctx.json({ status: true });
    }
    // An over-long `next` (an assistant's authorize URL carrying a large
    // `state`) is dropped, not refused: the account is still created, and they
    // start the connection again from the app.
    const next = safeNextPath(ctx.body.next !== undefined && ctx.body.next.length <= NEXT_MAX_LENGTH ? ctx.body.next : undefined);
    const token = randomBytes(24).toString("hex");
    // Written whether or not the address has an account, so the two take the
    // same work and the same time; /sign-up/finish refuses a taken address.
    await ctx.context.internalAdapter.createVerificationValue({
      identifier: SIGN_UP_PREFIX + token,
      value: email,
      expiresAt: new Date(Date.now() + LINK_MINUTES * 60_000),
    });
    const existing = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
    if (existing) {
      // Without `next`: the account is someone's, and whoever typed the
      // address needn't be them — a genuine Frac email shouldn't carry a
      // stranger's choice of where it lands (R-M5).
      const providerIds = existing.accounts.map((a) => a.providerId);
      const login = providerIds.includes("credential") ? "/login?mode=forgot" : "/login";
      sendAlreadyHaveAccountEmail(existing.user.email, providerIds, new URL(login, ctx.context.baseURL).href);
    } else {
      sendCreateAccountEmail(email, new URL(withNext(`${CREATE_PAGE}?token=${token}`, next), ctx.context.baseURL).href);
    }
    return ctx.json({ status: true });
  }
);

const finish = createAuthEndpoint(
  "/sign-up/finish",
  { method: "POST", body: z.object({ token: z.string(), name: z.string(), password: z.string() }), use: [formCsrfMiddleware] },
  async (ctx) => {
    const name = personName(ctx.body.name);
    if (!name) throw APIError.from("BAD_REQUEST", { code: "NAME_REQUIRED", message: "Give your name, up to 80 characters." });
    const { password } = ctx.body;
    if (password.length < PASSWORD_MIN_LENGTH) {
      throw APIError.from("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: `Use at least ${PASSWORD_MIN_LENGTH} characters.` });
    }
    if (password.length > PASSWORD_MAX_LENGTH) {
      throw APIError.from("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "That password is too long." });
    }
    // Hashed before the link is spent, so nothing after the spend can fail
    // but the database; and spent after the checks above, so a typo doesn't
    // cost the link.
    const hash = await ctx.context.password.hash(password);
    const link = await ctx.context.internalAdapter.consumeVerificationValue(SIGN_UP_PREFIX + ctx.body.token);
    if (!link) throw APIError.from("BAD_REQUEST", { code: "INVALID_TOKEN", message: "This link has expired or was already used." });
    const email = link.value;
    // The user and their password in one transaction: never a user without
    // the password they chose. Confirmed: the link reached the inbox. The
    // unique email decides a race with another link, or with a Google
    // sign-in since the link was sent.
    let user;
    try {
      user = await systemDb.$transaction(async (tx) => {
        const u = await tx.user.create({ data: { email, name, emailVerified: true } });
        await tx.authAccount.create({ data: { userId: u.id, providerId: "credential", accountId: u.id, password: hash } });
        return u;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw APIError.from("BAD_REQUEST", { code: "USER_ALREADY_EXISTS", message: "This address has an account now. Sign in instead." });
      }
      throw e;
    }
    // Email signup creates the user directly and skips the adapter's user hook.
    recordSignup(ctx);
    // Through Better Auth's adapter, so the session hooks in lib/auth/server.ts
    // run as for any sign-in.
    const session = await ctx.context.internalAdapter.createSession(user.id);
    if (!session) throw APIError.from("UNAUTHORIZED", { code: "FAILED_TO_CREATE_SESSION", message: "Couldn't sign you in." });
    await setSessionCookie(ctx, { session, user });
    return ctx.json({ status: true });
  }
);

export function emailFirstSignUp() {
  return { id: "email-first-sign-up", endpoints: { signUpStart: start, signUpFinish: finish } } satisfies BetterAuthPlugin;
}
