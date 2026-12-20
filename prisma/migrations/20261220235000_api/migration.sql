-- The REST API (docs/api.md): its changes say so in Activity, and a
-- categorization sent with a reference is remembered, so a retried call
-- doesn't move the line again.
SET lock_timeout = '5s';

ALTER TABLE "ActivityEvent" DROP CONSTRAINT "ActivityEvent_via_check";
ALTER TABLE "ActivityEvent" ADD CONSTRAINT "ActivityEvent_via_check" CHECK ("via" IN ('web', 'assistant', 'api'));

CREATE TABLE "ApiCategorization" (
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "reference" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "lineId" TEXT,
    "learned" BOOLEAN NOT NULL,
    "siblingsFixed" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiCategorization_pkey" PRIMARY KEY ("workspaceId", "reference")
);

ALTER TABLE "ApiCategorization" ADD CONSTRAINT "ApiCategorization_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ApiCategorization" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "ApiCategorization"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
