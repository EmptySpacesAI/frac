import { BRAND } from "@/lib/brand";
import { systemDb } from "@/lib/db";
import { slidingWindow } from "@/lib/slidingWindow";
import { clientIp } from "@/lib/oauthHttp";
import { LINK_MINUTES } from "./constants";

// The emails Frac sends, through Resend's HTTP API (no SDK: one POST): a link
// to create an account (lib/auth/signUp.ts), a link to reset a password, to an
// address that already has an account, instead of either, a note saying how it
// signs in; and an invitation to a company (lib/invite.ts). RESEND_API_KEY is the key — in production a
// send-only one, limited to notify.usefrac.app, the domain verified in Resend
// (DNS in Cloudflare). EMAIL_FROM overrides the sender. See docs/sign-in.md.
//
// Without a key, outside production, the link goes to the server log instead,
// so local sign-up needs no email setup. In production a missing key is an
// error: logging links there would let anyone with log access take any address.
const FROM = process.env.EMAIL_FROM || `${BRAND.name} <signin@notify.usefrac.app>`;

/** Whether this server can send them; /login offers sign-up and resets only if so. */
export function canSendEmail(): boolean {
  return process.env.NODE_ENV !== "production" || Boolean(process.env.RESEND_API_KEY);
}

// Emails one inbox may be sent in an hour. Better Auth limits requests per
// client IP; this stops someone spreading requests over many IPs to flood one
// inbox. The price: whoever keeps it full blocks that inbox's links for as long
// as they keep at it — Frac's answer stays "check your email" either way.
//
// Counted by inbox, not by address: Gmail ignores dots, and most mail hosts
// deliver a +tag to the same box, so a.b+1@gmail.com, ab+2@gmail.com and so on
// each had five of their own (R-M4). Over-merging only costs an allowance.
const PER_ADDRESS_PER_HOUR = 5;
const perAddress = slidingWindow(PER_ADDRESS_PER_HOUR, 3_600_000);
// And all of them together: many inboxes at once is the sender's reputation
// with Resend, and with every mail host after it (R-M4). Far above a day of
// real sign-ups; past it, nobody gets a link until the hour moves on.
const ALL_PER_HOUR = 100;
const all = slidingWindow(ALL_PER_HOUR, 3_600_000);
const ALL = "all";
// And by who asks, so one client can't spend everyone's hour: Better Auth lets
// an IP ask for 3 create-account links a minute, 180 an hour, and with the
// hundred gone nobody gets a link — a person held out by wrong passwords
// included, whose way back in is a reset. Counted when the load balancer says
// who asked (its last X-Forwarded-For hop).
const PER_ASKER_PER_HOUR = 10;
const perAsker = slidingWindow(PER_ASKER_PER_HOUR, 3_600_000);

/** Who asked for an email, as the load balancer saw them, or null when nothing says. */
export function askerOf(request: Pick<Request, "headers"> | undefined): string | null {
  return request ? clientIp(request) : null;
}

/** The inbox an address delivers to, as far as counting goes. */
export function inbox(address: string): string {
  const at = address.lastIndexOf("@");
  const domain = address.slice(at + 1).toLowerCase();
  let local = address.slice(0, at).toLowerCase().split("+")[0];
  if (domain === "gmail.com" || domain === "googlemail.com") local = local.replace(/\./g, "");
  return `${local}@${domain === "googlemail.com" ? "gmail.com" : domain}`;
}

/**
 * Counts an email to `address` against its hourly allowance, the asker's and
 * everyone's, or says one is spent.
 */
export function mayEmail(address: string, asker: string | null): boolean {
  if (asker && !perAsker.take(asker)) return false;
  const giveBack = () => {
    if (asker) perAsker.refund(asker);
  };
  if (!perAddress.take(inbox(address))) {
    giveBack();
    return false;
  }
  if (all.take(ALL)) return true;
  perAddress.refund(inbox(address));
  giveBack();
  console.error(`[auth] email not sent: ${ALL_PER_HOUR} sign-in emails an hour already sent.`);
  return false;
}

function refund(address: string): void {
  perAddress.refund(inbox(address));
  all.refund(ALL);
}

type Email = { to: string; subject: string; lines: string[]; url: string; action: string; replyTo?: string };

// Not awaited by the caller's response: the answer is "check your email"
// whether or not the address has an account, and a Resend round trip for only
// some of them would tell them apart by the wait. An email that isn't sent —
// for whatever reason — is logged, and handed back to the address's allowance.
function send(to: string, email: Email | Promise<Email | null>): void {
  void Promise.resolve(email)
    .then((e) => (e ? deliver(e) : refund(to)))
    .catch((e) => {
      refund(to);
      console.error("[auth] email not sent:", e instanceof Error ? e.message : e);
    });
}

export async function deliver({ to, subject, lines, url, action, replyTo }: Email): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === "production") throw new Error("RESEND_API_KEY is not set: sign-in emails can't be sent.");
    console.info(`[auth] "${subject}" for ${to}: ${url} (RESEND_API_KEY unset, so not emailed)`);
    return;
  }
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    // A Resend that never answers would hold the send, and the address's
    // allowance, forever (R-L6).
    signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: [to],
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject,
      text: [lines[0], "", url, "", ...lines.slice(1)].join("\n"),
      html:
        `<p>${escape(lines[0])}</p>` +
        `<p><a href="${escape(url)}" style="display:inline-block;padding:10px 16px;background:${BRAND.colors.tile};color:#fff;border-radius:6px;text-decoration:none">${escape(action)}</a></p>` +
        lines
          .slice(1)
          .map((l) => `<p>${escape(l)}</p>`)
          .join(""),
    }),
  });
  if (!res.ok) {
    // Resend's error body names the problem (unverified domain, bad key) and
    // never echoes the key.
    throw new Error(`Resend refused "${subject}" (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
}

const EXPIRY = `The link works once, for ${LINK_MINUTES} minutes.`;

// "Google": the ways in besides a password that are still offered, for the wording.
function providerNames(providerIds: string[]): string {
  const names: Record<string, string> = { google: "Google" };
  return [...new Set(providerIds.flatMap((p) => names[p] ?? []))].sort().join(" or ");
}

/**
 * Sign-in providers Frac has stopped offering. GitHub went on 2026-12-21; its
 * AuthAccount rows stay, but lead nowhere.
 */
const RETIRED_PROVIDERS = ["github"];

/**
 * Whether an account may set a password from an emailed link: one that has a
 * password, and one whose only ways in were providers Frac no longer offers —
 * without a link it could never sign in again. That second kind gives up what
 * sendSetPasswordEmail keeps for a Google user (the inbox standing in for the
 * provider account) because the alternative is a locked-out owner; it is the
 * same proof an email sign-up rests on. Read by the /reset-password hook in
 * ./server.ts, so a link written for anyone else stays unusable.
 */
export function maySetPassword(providerIds: string[]): boolean {
  if (providerIds.includes("credential")) return true;
  return providerIds.length > 0 && providerIds.every((p) => RETIRED_PROVIDERS.includes(p));
}

/** The link to /login/create, for an address with no account. Counted by the caller (mayEmail). */
export function sendCreateAccountEmail(to: string, url: string): void {
  send(to, {
    to,
    subject: `Create your ${BRAND.name} account`,
    action: "Create my account",
    url,
    lines: [
      `Open this link to choose your name and password and finish creating your ${BRAND.name} account as ${to}.`,
      EXPIRY,
      `If you didn't ask for it, ignore this email: no account is made without it.`,
    ],
  });
}

/**
 * For a create-account request with an address that has an account: how it
 * signs in, and a link to /login (`loginUrl`) — not a set-password link, for
 * the reason sendSetPasswordEmail gives. Counted by the caller (mayEmail).
 */
export function sendAlreadyHaveAccountEmail(to: string, providerIds: string[], loginUrl: string): void {
  const providers = providerNames(providerIds);
  const hasPassword = providerIds.includes("credential");
  send(to, {
    to,
    subject: `You already have a ${BRAND.name} account`,
    action: "Sign in",
    url: loginUrl,
    lines: [
      `Someone, probably you, tried to create a ${BRAND.name} account with ${to}, which already has one. ` +
        (hasPassword
          ? `Sign in with your password${providers ? ` or with ${providers}` : ""}; if you've forgotten it, choose “Forgot password?” there.`
          : maySetPassword(providerIds)
            ? `It signed in with GitHub, which ${BRAND.name} no longer offers: choose “Forgot password?” there to set a password.`
            : `Sign in with ${providers || "the way you did before"}.`),
      `If it wasn't you, ignore this email: nothing has changed.`,
    ],
  });
}

/**
 * Better Auth's forgot-password link — sent only to an account maySetPassword
 * allows. One that signs in with Google is told so instead, with no link: an
 * inbox is not the same person as the provider account (S62). A
 * Workspace address handed to someone new would otherwise let them set a
 * password on the old holder's account, and a suspended Workspace user who had
 * set one would keep getting in.
 */
export function sendSetPasswordEmail(user: { id: string; email: string }, url: string, asker: string | null): void {
  if (!mayEmail(user.email, asker)) {
    console.error(
      `[auth] email not sent: ${PER_ADDRESS_PER_HOUR} an hour already sent to this inbox, ${PER_ASKER_PER_HOUR} asked for from here, or ${ALL_PER_HOUR} to all.`
    );
    return;
  }
  send(user.email, setPasswordEmail(user, url));
}

async function setPasswordEmail(user: { id: string; email: string }, url: string): Promise<Email | null> {
  const accounts = await systemDb.authAccount.findMany({ where: { userId: user.id }, select: { providerId: true } });
  const providerIds = accounts.map((a) => a.providerId);
  if (!providerIds.includes("credential") && maySetPassword(providerIds)) {
    return {
      to: user.email,
      subject: `Set a password for ${BRAND.name}`,
      action: "Set a password",
      url,
      lines: [
        `Someone asked to set a ${BRAND.name} password for ${user.email}. This account signed in with GitHub, which ${BRAND.name} no longer offers; if it was you, set a password with this link and sign in with your email from now on.`,
        EXPIRY,
        `If you didn't ask for this, ignore this email: nothing has changed.`,
      ],
    };
  }
  if (providerIds.includes("credential")) {
    return {
      to: user.email,
      subject: `Reset your ${BRAND.name} password`,
      action: "Set a new password",
      url,
      lines: [
        `Someone asked to reset the ${BRAND.name} password for ${user.email}. If it was you, set a new one with this link.`,
        `${EXPIRY} Setting it signs you out everywhere and disconnects your AI assistants; connect them again after.`,
        `If you didn't ask for this, ignore this email: your password stays as it is.`,
      ],
    };
  }
  const providers = providerNames(providerIds);
  // No password and no provider: nothing to tell them how to do.
  if (!providers) return null;
  return {
    to: user.email,
    subject: `Signing in to ${BRAND.name}`,
    action: "Sign in",
    url: `${new URL(url).origin}/login`,
    lines: [
      `Someone asked to reset the ${BRAND.name} password for ${user.email}, but this account has no password: it signs in with ${providers}. Use that button on the sign-in page.`,
      `If you didn't ask for this, ignore this email: nothing has changed.`,
    ],
  };
}

/** Whether an invitation is emailed (lib/invite.ts). Without a key the owner tells them, in development too. */
export function emailsInvitations(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

// Invitations are counted apart from the sign-in links above, so that nobody
// can spend an inbox's links, or everyone's, by inviting. An inviter is a
// signed-in person, but accounts are free: hence the ceiling on all of them.
const DAY_MS = 86_400_000;
const INVITES_PER_INBOX_PER_DAY = 3;
const INVITES_PER_INVITER_PER_DAY = 10;
// A day's, and low: counted apart or not, every email goes out on one Resend
// account, whose own daily allowance the sign-in links need. Past it nobody is
// stuck, since the owner is told to pass the invitation on.
const ALL_INVITES_PER_DAY = 60;
const invitesToInbox = slidingWindow(INVITES_PER_INBOX_PER_DAY, DAY_MS);
const invitesByInviter = slidingWindow(INVITES_PER_INVITER_PER_DAY, DAY_MS);
const allInvites = slidingWindow(ALL_INVITES_PER_DAY, DAY_MS);

/**
 * Someone's address as a mail about them may print it, or null. Checked or not,
 * an address is words its owner picked, and me+your-account-is-locked@…,
 * account.is.locked@… or me@call-us.example is a sentence coming from us: its
 * +tag is dropped, and one that is long, holds a number to call (555-0100 and
 * 555.0100 included), has a hyphen in its domain, or has more than two words
 * before the @ or three labels after it goes unnamed. Stricter than an invoice's
 * (lib/invoiceEmail.ts), whose reader should be told who wants their money.
 */
function plainAddress(email: string): string | null {
  const m = /^([a-z0-9]+(?:[._-][a-z0-9]+)?)(?:\+[^@]*)?@([a-z0-9]+(?:\.[a-z0-9]+){1,2})$/i.exec(email);
  return m && m[1].length <= 30 && m[2].length <= 40 && !/\d{5}/.test((m[1] + m[2]).replace(/[._-]/g, "")) ? `${m[1]}@${m[2]}` : null;
}

/**
 * Tells someone they were invited to a company's books. Awaited, unlike the
 * links above: the inviter is told whether it went, and has to pass it on
 * themselves if it didn't. False when a limit is spent or Resend refused it.
 *
 * The mail goes to whatever address the inviter typed, from Frac's own domain,
 * so it must say nothing they wrote: a company named "Your account is locked,
 * call 555-0100", or a person, would be Frac sending that sentence. It names
 * the inviter by the one thing about them that is checked, their address, if it
 * is a plain one, and never repeats the address it was sent to, whose +tag the
 * inviter typed. The company and the inviter's name are shown after sign-in
 * (InvitationList). The link is Frac's own sign-in page and grants nothing.
 */
export async function sendInvitationEmail(input: {
  to: string;
  inviter: { userId: string; email: string };
  /** /login on this app. */
  url: string;
  days: number;
}): Promise<boolean> {
  const { to, inviter, url, days } = input;
  const who = plainAddress(inviter.email);
  const taken: Array<() => void> = [];
  const take = (w: ReturnType<typeof slidingWindow>, key: string) => {
    if (!w.take(key)) return false;
    taken.push(() => w.refund(key));
    return true;
  };
  const giveBack = () => taken.forEach((undo) => undo());
  if (!take(invitesByInviter, inviter.userId) || !take(invitesToInbox, inbox(to)) || !take(allInvites, ALL)) {
    giveBack();
    console.error("[auth] invitation not emailed: a limit on invitations is spent.");
    return false;
  }
  try {
    await deliver({
      to,
      subject: `You're invited to a company's books on ${BRAND.name}`,
      action: `Open ${BRAND.name}`,
      url,
      lines: [
        `${who ?? "Someone"} invited you to work with them in ${BRAND.name}, where they keep their company's books. ` +
          `Sign in with the address this came to, to see which company it is, and to accept or decline.`,
        `The invitation is open for ${days} days. Nothing happens until you accept.`,
        `If you don't know ${who ?? "who this is"}, ignore this email. ${BRAND.name} will never ask you for a password or a payment by email.`,
      ],
    });
    return true;
  } catch (e) {
    // Only the inbox's: nothing reached it. The inviter's and everyone's stay
    // spent, or refused addresses would be unlimited calls on the key the
    // sign-in links need.
    invitesToInbox.refund(inbox(to));
    console.error("[auth] invitation not emailed:", e instanceof Error ? e.message : e);
    return false;
  }
}
