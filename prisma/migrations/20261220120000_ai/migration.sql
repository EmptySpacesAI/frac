-- AI category suggestions and chat (lib/ai/), off until an owner turns them
-- on. Two ledger tables, under row-level security like every other (ENABLE,
-- never FORCE: the owner runs migrations and pg_dump). Nothing here books
-- anything: a suggestion is only ever shown.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "aiEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "AiSuggestion" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "matchKey" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "accountId" TEXT,
    "reason" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiSuggestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiSuggestion_direction_check" CHECK ("direction" IN ('IN', 'OUT'))
);

CREATE UNIQUE INDEX "AiSuggestion_workspaceId_matchKey_direction_key" ON "AiSuggestion"("workspaceId", "matchKey", "direction");
CREATE INDEX "AiSuggestion_workspaceId_accountId_idx" ON "AiSuggestion"("workspaceId", "accountId");

ALTER TABLE "AiSuggestion" ADD CONSTRAINT "AiSuggestion_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AiSuggestion" ADD CONSTRAINT "AiSuggestion_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AiSuggestion" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "AiSuggestion"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());

CREATE TABLE "AiUsage" (
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AiUsage_pkey" PRIMARY KEY ("workspaceId", "day")
);

ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AiUsage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "AiUsage"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
