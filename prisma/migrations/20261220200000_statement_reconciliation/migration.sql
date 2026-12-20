-- Reconciling an account against the bank's statement (lib/statements.ts).
SET lock_timeout = '5s';

CREATE TABLE "StatementReconciliation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "accountId" TEXT NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "openingCents" BIGINT NOT NULL,
    "endingCents" BIGINT NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StatementReconciliation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StatementReconciliation_workspaceId_id_key" ON "StatementReconciliation"("workspaceId", "id");
CREATE UNIQUE INDEX "StatementReconciliation_workspaceId_accountId_endDate_key" ON "StatementReconciliation"("workspaceId", "accountId", "endDate");
-- One under way per account. Prisma can't describe a partial index, so
-- schema.prisma only says so in words.
CREATE UNIQUE INDEX "StatementReconciliation_one_open_key" ON "StatementReconciliation"("workspaceId", "accountId") WHERE "finishedAt" IS NULL;
-- Composite: the account is the browser's pick, and a foreign-key check bypasses RLS.
ALTER TABLE "StatementReconciliation" ADD CONSTRAINT "StatementReconciliation_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StatementReconciliation" ADD CONSTRAINT "StatementReconciliation_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "StatementLine" (
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "reconciliationId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,

    -- An item is on one statement of an account.
    CONSTRAINT "StatementLine_pkey" PRIMARY KEY ("workspaceId", "accountId", "itemKey")
);
CREATE INDEX "StatementLine_workspaceId_reconciliationId_idx" ON "StatementLine"("workspaceId", "reconciliationId");
ALTER TABLE "StatementLine" ADD CONSTRAINT "StatementLine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StatementLine" ADD CONSTRAINT "StatementLine_workspaceId_reconciliationId_fkey" FOREIGN KEY ("workspaceId", "reconciliationId") REFERENCES "StatementReconciliation"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StatementReconciliation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "StatementReconciliation"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "StatementLine" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "StatementLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
