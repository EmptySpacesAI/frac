import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { systemDb } from "@/lib/db";
import { slidingWindow } from "@/lib/slidingWindow";
import {
  EMAIL_MAX_LENGTH,
  LINK_MINUTES,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  RESET_PAGE,
  SESSION_COOKIE_PREFIX,
} from "./constants";
import { askerOf, mayAskForReset, sendSetPasswordEmail } from "./email";
import { recordSignup } from "./referral";
import { cleanPersonName, emailFirstSignUp, HASHED_LINK, hashedLinkIdentifier, SIGN_UP_PREFIX } from "./signUp";

// Sign-in. Better Auth runs inside the app and keeps its users, sessions and
// provider links in our own Postgres (the global tables, through systemDb —
// none of it is workspace data). See docs/sign-in.md.
//
// Two ways in: Google, or an email and a password. Google is offered only when
// both of its env vars are set, so a missing credential hides the button
// instead of failing at the provider.
const socialProviders = {
  ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          // Always show Google's account chooser, so someone signed into
          // several Google accounts can pick the work one.
          prompt: "select_account" as const,
        },
      }
    : {}),
};

// Better Auth's prefix for a set-password link in Verification; the value is the user's id.
const RESET_PREFIX = "reset-password:";

export type SignInProvider = "google";

export const signInProviders = Object.keys(socialProviders) as SignInProvider[];

export const auth = betterAuth({
  // Unset locally, where Better Auth takes the origin from the request.
  baseURL: process.env.APP_BASE_URL,
  // BETTER_AUTH_SECRET, read by Better Auth itself. It signs the session cookie
  // and encrypts provider tokens; production refuses to start without it.
  database: prismaAdapter(systemDb, { provider: "postgresql" }),
  socialProviders,
  // Email and password: signing in and forgotten passwords are Better Auth's;
  // creating an account is lib/auth/signUp.ts's, email first, so its own
  // sign-up is off. Every user's address is confirmed, as with Google;
  // requireEmailVerification is a backstop that never bites.
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    requireEmailVerification: true,
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH,
    resetPasswordTokenExpiresIn: LINK_MINUTES * 60,
    // Sends a link only to an account that has a password (lib/auth/email.ts
    // says why), so a Google user can't gain one this way. The link
    // lands on /login/reset and nowhere else: whoever asks for it needn't be
    // its owner, and a `next` of theirs would pick where a genuine Frac email
    // sends the owner once signed in — an OAuth consent page for their own
    // client, say (R-M5).
    sendResetPassword: async ({ user, url }) => {
      const link = new URL(url);
      link.searchParams.set("callbackURL", RESET_PAGE);
      sendSetPasswordEmail(user, link.href);
    },
    // Whoever might have had the old password is out: every session, and every
    // API and OAuth token, which would otherwise outlive it — one minted with a
    // stolen password is exactly what a reset is for. Better Auth saves the
    // password and then calls this, outside any transaction of ours, so the
    // before hook below signs them out first as well: a failure here can't
    // leave the new password set and the old sessions live (R-L1). The other
    // reset links in the inbox go too — the password just set is the one that
    // stands, not whichever link is clicked next within the hour (R-M2).
    // revokeSessionsOnPasswordReset is a third pass over the sessions.
    revokeSessionsOnPasswordReset: true,
    onPasswordReset: async ({ user }) => {
      await signOutEverywhere(user.id, { resetLinks: true });
      wrongPasswords.clear(user.email);
    },
  },
  plugins: [emailFirstSignUp()],
  // Emailed links' tokens hashed at rest (hashedLinkIdentifier says how).
  // OAuth state, which lasts ten minutes and proves nothing on its own, stays
  // as Better Auth keeps it.
  verification: {
    storeIdentifier: {
      default: "plain",
      overrides: { [SIGN_UP_PREFIX]: { hash: hashedLinkIdentifier }, [RESET_PREFIX]: { hash: hashedLinkIdentifier } },
    },
  },
  // Asking for a create-account link, like asking for a set-password link
  // (Better Auth's own rule for that): 3 a minute per IP.
  rateLimit: { customRules: { "/sign-up/start": { window: 60, max: 3 } } },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // No address is longer than 254 characters, and Better Auth's check
      // takes one of any length: a 10 MB one was counted below and kept in
      // memory, and written to Verification by /sign-up/start (R-C1).
      const email = (ctx.body as { email?: unknown } | undefined)?.email;
      if (typeof email === "string" && email.length > EMAIL_MAX_LENGTH) {
        throw APIError.from("BAD_REQUEST", { code: "INVALID_EMAIL", message: "That isn't an email address." });
      }
      // Wrong passwords per address, on top of Better Auth's per-IP limit,
      // which guesses spread over many IPs walk around. Past the limit the
      // address answers "too many tries" for the rest of the window, right
      // password or not; a reset (which proves the inbox) clears it. The slot
      // is taken before the password is checked, not counted after: hashing
      // runs off the event loop, so a burst of guesses sent at once all found
      // room under a count that grew only as each one failed (R-H2).
      if (ctx.path === "/sign-in/email" && !wrongPasswords.take(signInEmail(ctx.body))) {
        throw APIError.from("TOO_MANY_REQUESTS", { code: "TOO_MANY_ATTEMPTS", message: "Too many wrong passwords. Try again later." });
      }
      // Every request for a set-password link is the asker's, whether or not
      // the address has an account (lib/auth/email.ts → mayAskForReset).
      if (
        ctx.path === "/request-password-reset" &&
        !mayAskForReset(askerOf(ctx.request ?? (ctx.headers ? { headers: ctx.headers } : undefined)))
      ) {
        throw APIError.from("TOO_MANY_REQUESTS", { code: "TOO_MANY_LINK_REQUESTS", message: "Too many requests for a link from here. Try again in an hour." });
      }
      if (ctx.path === "/reset-password") {
        const body = ctx.body as { token?: unknown; newPassword?: unknown } | undefined;
        // `||`, as Better Auth reads it: an empty token in the body beside a
        // real one in the query must find the same link here as there.
        const token = body?.token || (ctx.query as { token?: unknown } | undefined)?.token;
        const password = body?.newPassword;
        const link =
          typeof token === "string" ? await ctx.context.internalAdapter.findVerificationValue(RESET_PREFIX + token) : null;
        if (link && link.expiresAt > new Date()) {
          // Only a password is ever reset. Better Auth writes a link for any
          // user who asks, and its /reset-password gives one with no password
          // a password; a Google user is emailed no link (S62), and here one
          // couldn't be used if it were.
          const credential = await systemDb.authAccount.findFirst({
            where: { userId: link.value, providerId: "credential" },
            select: { id: true },
          });
          if (!credential) throw APIError.from("BAD_REQUEST", { code: "INVALID_TOKEN", message: "Invalid token" });
          // A good link and a password Better Auth will take: out goes
          // everyone before the new password is saved (onPasswordReset above
          // says why).
          if (
            typeof password === "string" &&
            password.length >= PASSWORD_MIN_LENGTH &&
            password.length <= PASSWORD_MAX_LENGTH
          ) {
            await signOutEverywhere(link.value, { resetLinks: false });
          }
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-in/email") return;
      const returned = ctx.context.returned;
      const code = returned instanceof APIError ? (returned.body as { code?: string } | undefined)?.code : undefined;
      // A disabled account (the session hook below refuses it) answers like a
      // wrong password: "your account is disabled" told whoever typed it that
      // the password was right (R-L2). So it keeps its slot like one too: a
      // refund showed in the next answer — TOO_MANY_ATTEMPTS or not — which
      // guess had been right.
      const failed = code === "INVALID_EMAIL_OR_PASSWORD" || code === "FAILED_TO_CREATE_SESSION";
      if (!failed) wrongPasswords.refund(signInEmail(ctx.body));
      if (code === "FAILED_TO_CREATE_SESSION") {
        throw APIError.from("UNAUTHORIZED", { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
      }
    }),
  },
  account: {
    // Better Auth's `account` model; ours is the ledger's chart of accounts.
    modelName: "authAccount",
    // Nothing here calls Google on the user's behalf, but the tokens
    // are stored anyway — so not in plain text.
    encryptOAuthTokens: true,
    // A second provider with the same email attaches to the existing user only
    // when that provider says the email is verified (Better Auth's rule; no
    // provider is "trusted" to skip it). A password user's address was
    // confirmed before the account existed, so Google links to it too.
    accountLinking: { enabled: true },
  },
  // Seven days from sign-in, then sign in again. Better Auth would otherwise push
  // the row's expiry forward as it's used, but the matching cookie refresh is
  // lost: sessions are read from Server Components, which can't set cookies. So
  // the row and the cookie agree instead.
  session: { expiresIn: 60 * 60 * 24 * 7, disableSessionRefresh: true },
  advanced: {
    cookiePrefix: SESSION_COOKIE_PREFIX,
    // The ALB appends the address that connected to it to X-Forwarded-For,
    // after whatever the client sent. Untrusted, Better Auth gave up on any
    // header with two values, and every such client — one sending its own
    // X-Forwarded-For included — shared one sign-in bucket that an attacker
    // could keep full (A1-14). The ALB's own addresses are the VPC's, so the
    // chain is read from the right, past private ranges, to the client.
    ipAddress: { trustedProxies: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"] },
  },
  // Nothing in the app renames a user, and a name is load-bearing: the
  // categoriser books money to a founder's name as theirs. Left on, any member
  // could rename themselves "Amazon Web" and steer every AWS charge (D1-9).
  //
  // Nor change a password in place: nothing in the app offers it, and it would
  // skip onPasswordReset's revoking. A new password goes by an emailed link.
  //
  // Nor hand out the provider tokens stored for a user, or refresh them:
  // nothing here uses them, so no endpoint should either (R-L10).
  disabledPaths: ["/update-user", "/change-password", "/get-access-token", "/refresh-token", "/account-info"],
  onAPIError: { errorURL: "/login" },
  databaseHooks: {
    user: {
      create: {
        // Only verified emails become users: a provider's, or one a
        // create-account link reached (lib/auth/signUp.ts). An unverified one
        // would squat on the address: its owner's verified sign-in could then
        // neither create a user (email taken) nor link to this one (not
        // verified), and a pending invitation for that email would go to
        // whoever made it. The code comes back to /login as
        // ?error=email_not_verified.
        before: async (user) => {
          if (!user.emailVerified) {
            throw APIError.from("FORBIDDEN", {
              code: "email_not_verified",
              message: "The provider has not verified this email address.",
            });
          }
          // A provider's name is whatever was typed there, and a name is
          // load-bearing (founder matching, the Team page, the activity
          // log): cleaned like one typed at email sign-up — no bidi override
          // to make it read as something else (R-L8).
          return { data: { ...user, name: cleanPersonName(user.name ?? "").slice(0, 80) } };
        },
        after: async (_user, ctx) => recordSignup(ctx),
      },
    },
    account: {
      create: {
        // A provider vouches for an address, not a person: the address can
        // change hands (finance@ passed to someone new, a Google Workspace
        // user deleted and re-created). The same provider vouching for this
        // user under a *different* account id is that signature — a new
        // person behind the old address — so it is refused rather than
        // linked into the old person's companies (S62). A second way in (a
        // password, then Google) still links, as docs/sign-in.md describes.
        before: async (account) => {
          const other = await systemDb.authAccount.findFirst({
            where: { userId: account.userId, providerId: account.providerId, accountId: { not: account.accountId } },
            select: { id: true },
          });
          if (other) {
            throw APIError.from("FORBIDDEN", {
              code: "account_reassigned",
              message: "This address already belongs to a different account at this provider.",
            });
          }
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const user = await systemDb.user.findUnique({
            where: { id: session.userId },
            select: { isDisabled: true },
          });
          // Refuses the sign-in: Better Auth sends them back to /login with
          // ?error=unable_to_create_session.
          if (!user || user.isDisabled) return false;
        },
        // Bookkeeping, not a gate: Better Auth runs this before it sets the
        // cookie and would turn a throw into a failed sign-in. Invitations are
        // not accepted here — joining a company is a click of the invitee's
        // own, on /welcome or the in-app banner (M32).
        after: async (session) => {
          try {
            await systemDb.user.update({
              where: { id: session.userId },
              data: { lastLoginAt: new Date() },
              select: { id: true },
            });
          } catch (e) {
            console.error("[auth] after sign-in:", e);
          }
        },
      },
    },
  },
});

// 10 wrong passwords per address per 15 minutes (hooks above).
const wrongPasswords = slidingWindow(10, 15 * 60_000);

/**
 * Every session and token of the user's, in one transaction — and, once the
 * new password is saved, their other set-password links. Not before: the
 * link being used is one of them.
 */
async function signOutEverywhere(userId: string, { resetLinks }: { resetLinks: boolean }): Promise<void> {
  await systemDb.$transaction([
    systemDb.session.deleteMany({ where: { userId } }),
    systemDb.apiToken.deleteMany({ where: { userId } }),
    systemDb.oAuthCode.deleteMany({ where: { userId } }),
    ...(resetLinks
      ? [systemDb.verification.deleteMany({ where: { value: userId, identifier: { startsWith: HASHED_LINK + RESET_PREFIX } } })]
      : []),
  ]);
}

function signInEmail(body: unknown): string {
  const email = (body as { email?: unknown } | undefined)?.email;
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}
