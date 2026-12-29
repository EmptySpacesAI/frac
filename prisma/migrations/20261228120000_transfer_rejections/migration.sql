-- Pairs of transactions a person unmatched as a transfer (lib/transfers.ts):
-- the matchers that run after every sync skip them. The release before this
-- one never reads the table, and deletes a transaction as it always has: the
-- rows naming it go with it by the cascade.
SET lock_timeout = '5s';

CREATE TABLE "TransferRejection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "lowId" TEXT NOT NULL,
    "highId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransferRejection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TransferRejection_workspaceId_lowId_highId_key" ON "TransferRejection"("workspaceId", "lowId", "highId");
CREATE INDEX "TransferRejection_workspaceId_highId_idx" ON "TransferRejection"("workspaceId", "highId");

ALTER TABLE "TransferRejection" ADD CONSTRAINT "TransferRejection_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TransferRejection" ADD CONSTRAINT "TransferRejection_workspaceId_lowId_fkey"
    FOREIGN KEY ("workspaceId", "lowId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TransferRejection" ADD CONSTRAINT "TransferRejection_workspaceId_highId_fkey"
    FOREIGN KEY ("workspaceId", "highId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TransferRejection" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "TransferRejection"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
