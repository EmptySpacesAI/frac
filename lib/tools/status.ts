import type { TenantDb } from "@/lib/db";
import { toolOf, type ToolDef } from "@/lib/tools/formats";
import { TOOL_REFERENCE_PREFIX } from "@/lib/ownEntries";

type ImportedTool = { tool: ToolDef; entries: number; from: Date; to: Date };

/** What has been imported from each tool so far, the latest import first. Row-level security keeps it to the company. */
export async function importedTools(db: TenantDb): Promise<ImportedTool[]> {
  const rows = await db.$queryRaw<Array<{ tool: string; entries: number; from: Date; to: Date }>>`
    SELECT split_part("clientReference", ':', 2) AS tool, count(*)::int AS entries,
           min("date") AS "from", max("date") AS "to"
    FROM "JournalEntry"
    WHERE "JournalEntry"."workspaceId" = current_workspace_id() AND "clientReference" LIKE ${`${TOOL_REFERENCE_PREFIX}%`}
    GROUP BY 1
    ORDER BY max("createdAt") DESC
  `;
  return rows.flatMap(({ tool: id, ...r }) => {
    const tool = toolOf(id);
    return tool ? [{ tool, ...r }] : [];
  });
}
