-- Who changed the books, and how (sweep S87). A ledger table: row-level
-- security like every other (ENABLE, never FORCE — the owner runs migrations
-- and pg_dump). lib/activity.ts writes it; the Activity page and the MCP tool
-- list_activity read it.
CREATE TABLE "ActivityEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,
    "who" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "client" TEXT,
    "action" TEXT NOT NULL,
    "detail" TEXT NOT NULL,

    CONSTRAINT "ActivityEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ActivityEvent_via_check" CHECK ("via" IN ('web', 'assistant'))
);

CREATE INDEX "ActivityEvent_workspaceId_at_idx" ON "ActivityEvent"("workspaceId", "at");

ALTER TABLE "ActivityEvent" ADD CONSTRAINT "ActivityEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ActivityEvent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "ActivityEvent"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
