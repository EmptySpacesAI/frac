import type { TenantDb } from "@/lib/db";
import { toolOf, type ToolDef } from "@/lib/tools/formats";
import { TOOL_REFERENCE_PREFIX } from "@/lib/ownEntries";

export type ImportedTool = { tool: ToolDef; entries: number; from: Date; to: Date; lastAt: Date };

/** What has been imported from each tool so far, the latest import first. Row-level security keeps it to the company. */
export async function importedTools(db: TenantDb): Promise<ImportedTool[]> {
  const rows = await db.$queryRaw<Array<{ tool: string; entries: number; from: Date; to: Date; lastAt: Date }>>`
    SELECT split_part("clientReference", ':', 2) AS tool, count(*)::int AS entries,
           min("date") AS "from", max("date") AS "to", max("createdAt") AS "lastAt"
    FROM "JournalEntry"
    WHERE "clientReference" LIKE ${`${TOOL_REFERENCE_PREFIX}%`}
    GROUP BY 1
    ORDER BY 5 DESC
  `;
  return rows.flatMap(({ tool: id, ...r }) => {
    const tool = toolOf(id);
    return tool ? [{ tool, ...r }] : [];
  });
}
