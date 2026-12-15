-- CategoryRule: what a workspace has taught the categoriser. A ledger table,
-- so it gets the same isolation as the rest (README → "Adding a ledger model").

CREATE TABLE "CategoryRule" (
    "id"          TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "matchKey"    TEXT NOT NULL,
    "direction"   TEXT NOT NULL,
    "accountId"   TEXT NOT NULL,
    "source"      TEXT NOT NULL DEFAULT 'LEARNED',
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategoryRule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CategoryRule_workspaceId_matchKey_direction_key" ON "CategoryRule"("workspaceId", "matchKey", "direction");
CREATE INDEX "CategoryRule_workspaceId_accountId_idx" ON "CategoryRule"("workspaceId", "accountId");

ALTER TABLE "CategoryRule" ADD CONSTRAINT "CategoryRule_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Composite, so a rule can't point at another workspace's account (foreign-key
-- checks bypass RLS). Cascade: an account that is deleted takes its rules along.
ALTER TABLE "CategoryRule" ADD CONSTRAINT "CategoryRule_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CategoryRule" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "CategoryRule"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
