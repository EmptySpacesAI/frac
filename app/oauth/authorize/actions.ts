"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { systemDb, workspaceDb } from "@/lib/db";
import { noteWeb } from "@/lib/activity";
import { getSession } from "@/lib/auth/session";
import { resolveUserId } from "@/lib/auth/workspace";
import { originFromHeaders } from "@/lib/auth/constants";
import { API_TOKEN_ACCESS } from "@/lib/apiTokens";
import { consentDecision } from "@/lib/oauth";

const Choice = z.object({
  allow: z.boolean(),
  workspaceId: z.string().min(1),
  access: z.enum(API_TOKEN_ACCESS),
});

/**
 * Allow or Deny on the consent page. Returns where to send the person — the
 * app's redirect URI, with a code or with access_denied — and the page
 * navigates there itself: a redirect after a form POST would fall foul of the
 * CSP's form-action 'self' in Chrome, and the app may be a custom scheme.
 * No redirect is "say it here" (lib/oauth.ts consentDecision).
 */
export async function decide(
  query: string,
  raw: unknown
): Promise<{ ok: true; redirect: string | null } | { ok: false; error: string }> {
  // Not requireSession: its redirect to /login would drop the authorize URL,
  // and the connection would have to start over from the app (A2-18).
  const session = await getSession();
  if (!session) return { ok: false, error: "You've been signed out. Reload this page, sign in, and allow it again." };
  const userId = await resolveUserId(session);
  const user = await systemDb.user.findUnique({ where: { id: userId }, select: { isDisabled: true } });
  if (!user || user.isDisabled) return { ok: false, error: "Your account is disabled." };

  const choice = Choice.safeParse(raw);
  if (!choice.success) return { ok: false, error: "Choose a company and the access to give." };
  const origin = originFromHeaders(await headers());
  const r = await consentDecision(new URLSearchParams(query), userId, choice.data, origin);
  if (!r.ok) return r;
  if (r.allowed) {
    // The app's name is its own claim, as the page said (R-M43).
    await noteWeb(
      { db: workspaceDb(choice.data.workspaceId), userId, session },
      "Allowed an assistant",
      `${r.allowed.clientName}, ${r.allowed.access === "WRITE" ? "read & write" : "read only"}`
    );
  }
  return { ok: true, redirect: r.redirect };
}
