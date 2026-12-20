"use server";

import { z } from "zod";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { parseInputDate } from "@/lib/period";
import { toolOf } from "@/lib/tools/formats";
import { removeToolEntries } from "@/lib/tools/write";

const Remove = z.object({ ws: z.string(), tool: z.string(), from: z.string(), to: z.string() });

/** Takes back what was imported from a tool between two days (lib/tools/write.ts). */
export async function removeImported(input: z.infer<typeof Remove>) {
  const parsed = Remove.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  // Entries sit at UTC midnight of their day, whatever zone this server is in.
  const day = (v: string) => (parseInputDate(v) ? new Date(`${v}T00:00:00.000Z`) : null);
  const from = parsed.success ? day(parsed.data.from) : null;
  const to = parsed.success ? day(parsed.data.to) : null;
  if (!parsed.success || !tool || !from || !to) return { ok: false as const, error: "Pick both days." };
  if (from > to) return { ok: false as const, error: "The first day is after the last." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  const r = await removeToolEntries(auth.ctx.db, tool, from, to);
  if (r.ok && r.removed) {
    revalidateBooks();
    await noteWeb(auth.ctx, `Removed an import from ${tool.name}`, `${r.removed} entries, ${parsed.data.from} to ${parsed.data.to}`);
  }
  return r;
}
