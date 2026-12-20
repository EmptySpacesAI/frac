"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { archiveLabel, createLabel, renameLabel } from "@/lib/labels";
import { LABEL_KINDS, LABEL_WORDS, type LabelKind } from "@/lib/labelKinds";
import type { WorkspaceDb } from "@/lib/db";
import type { Result } from "@/lib/result";

const New = z.object({ kind: z.enum(LABEL_KINDS), name: z.string().max(500) });
const Rename = z.object({ id: z.string().min(1), name: z.string().max(500) });
const Archive = z.object({ id: z.string().min(1), archived: z.boolean() });
const BAD_INPUT = { ok: false as const, error: "Check your inputs." };

async function words(db: WorkspaceDb, id: string): Promise<string> {
  const l = await db.label.findUnique({ where: { id }, select: { kind: true, name: true } });
  return l ? `${LABEL_WORDS[l.kind as LabelKind].one} ${l.name}` : "a label";
}

// Names no existing row, so it takes the company the page was rendered for (L17).
export async function addLabel(workspaceId: unknown, raw: unknown): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = New.safeParse(raw);
  if (!parsed.success) return BAD_INPUT;
  const r = await createLabel(ws.ctx.db, parsed.data);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, `Added a ${LABEL_WORDS[parsed.data.kind].one}`, r.name);
  return { ok: true };
}

export async function saveLabelName(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const parsed = Rename.safeParse(raw);
  if (!parsed.success) return BAD_INPUT;
  const before = await words(ws.ctx.db, parsed.data.id);
  const r = await renameLabel(ws.ctx.db, parsed.data.id, parsed.data.name);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Renamed", `${before} → ${await words(ws.ctx.db, parsed.data.id)}`);
  return r;
}

export async function setLabelArchived(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const parsed = Archive.safeParse(raw);
  if (!parsed.success) return BAD_INPUT;
  const r = await archiveLabel(ws.ctx.db, parsed.data.id, parsed.data.archived);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, parsed.data.archived ? "Archived" : "Restored", await words(ws.ctx.db, parsed.data.id));
  return r;
}
