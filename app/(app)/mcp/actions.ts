"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { API_TOKEN_ACCESS, createApiToken, listApiTokens, revokeApiToken } from "@/lib/apiTokens";
import { noteWeb } from "@/lib/activity";

// API tokens for the MCP endpoint (lib/apiTokens.ts). Any member can make one
// for themselves: it can do what they can, no more, and a read-only one less.
// Both actions take the rendered workspace — a token is for one company, and
// it must be the one on screen, not one switched to in another tab.

const DAY_MS = 24 * 60 * 60 * 1000;

// Plenty for every assistant and machine one person has, and a ceiling on
// what a stuck script can create.
const MAX_TOKENS_PER_MEMBER = 20;

const CreateInput = z.object({
  name: z.string().trim().min(1, "Give the token a name, so you can tell it apart later.").max(60),
  access: z.enum(API_TOKEN_ACCESS),
  // Days until it stops working; null is "until revoked".
  expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]),
});

export async function createToken(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true; secret: string } | { ok: false; error: string }> {
  // A viewer may connect an assistant too — one that only reads (S88).
  const ws = await requireRenderedWorkspace(workspaceId, { allowViewer: true });
  if (!ws.ok) return ws;
  const parsed = CreateInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const { userId, workspace } = ws.ctx;
  if (ws.ctx.role === "VIEWER" && parsed.data.access !== "READ") {
    return { ok: false, error: "With view-only access, a token can only read." };
  }

  // Tokens made here; apps connected by OAuth are not this form's to count.
  const mine = (await listApiTokens(workspace.id, { userId, role: "MEMBER" })).filter((t) => !t.oauth);
  if (mine.length >= MAX_TOKENS_PER_MEMBER) {
    return { ok: false, error: `That's ${MAX_TOKENS_PER_MEMBER} tokens — revoke one you no longer use first.` };
  }

  const { name, access, expiresInDays } = parsed.data;
  const { secret } = await createApiToken({
    userId,
    workspaceId: workspace.id,
    name,
    access,
    expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * DAY_MS) : null,
  });
  // A key to the books is the company's business (R-M43).
  await noteWeb(
    ws.ctx,
    "Made an API token",
    `${name}, ${access === "WRITE" ? "read & write" : "read only"}, ${expiresInDays ? `for ${expiresInDays} days` : "until revoked"}`
  );
  revalidatePath("/mcp");
  // The one time the secret leaves the server. It is not stored; only its hash is.
  return { ok: true, secret };
}

export async function revokeToken(
  workspaceId: string,
  rawId: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId, { allowViewer: true });
  if (!ws.ok) return ws;
  const id = typeof rawId === "string" ? rawId : "";
  // An owner can revoke anyone's; a member their own (lib/apiTokens.ts).
  const viewer = { userId: ws.ctx.userId, role: ws.ctx.role };
  const token = (await listApiTokens(ws.ctx.workspace.id, viewer)).find((t) => t.id === id);
  const revoked = token && (await revokeApiToken(ws.ctx.workspace.id, id, viewer));
  if (token && revoked) {
    const whose = token.owner.userId === ws.ctx.userId ? "" : ` (${token.owner.name || token.owner.email}'s)`;
    await noteWeb(ws.ctx, token.oauth ? "Disconnected an assistant" : "Revoked an API token", `${token.name}${whose}`);
  }
  revalidatePath("/mcp");
  return revoked ? { ok: true } : { ok: false, error: "That token is already gone." };
}
