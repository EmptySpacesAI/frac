-- What is booked again and again (lib/recurring.ts). New tables, so nothing
-- already in the books changes.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "RecurringEntry" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "name" TEXT NOT NULL,
    "direction" TEXT,
    "frequency" TEXT NOT NULL,
    "firstOn" TIMESTAMP(3) NOT NULL,
    "lastOn" TIMESTAMP(3),
    "monthEnd" BOOLEAN NOT NULL DEFAULT false,
    "auto" BOOLEAN NOT NULL,
    "handledThrough" TIMESTAMP(3),
    "waiting" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RecurringEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RecurringLine" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "recurringId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "accountId" TEXT NOT NULL,
    "debitCents" BIGINT NOT NULL DEFAULT 0,
    "creditCents" BIGINT NOT NULL DEFAULT 0,
    "memo" TEXT,

    CONSTRAINT "RecurringLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RecurringEntry_workspaceId_id_key" ON "RecurringEntry"("workspaceId", "id");

-- CreateIndex
CREATE INDEX "RecurringLine_workspaceId_recurringId_idx" ON "RecurringLine"("workspaceId", "recurringId");

-- CreateIndex
CREATE INDEX "RecurringLine_workspaceId_accountId_idx" ON "RecurringLine"("workspaceId", "accountId");

-- AddForeignKey
ALTER TABLE "RecurringEntry" ADD CONSTRAINT "RecurringEntry_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecurringLine" ADD CONSTRAINT "RecurringLine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecurringLine" ADD CONSTRAINT "RecurringLine_workspaceId_recurringId_fkey" FOREIGN KEY ("workspaceId", "recurringId") REFERENCES "RecurringEntry"("workspaceId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "RecurringLine" ADD CONSTRAINT "RecurringLine_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "RecurringEntry" ADD CONSTRAINT "RecurringEntry_frequency_check" CHECK ("frequency" IN ('WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'));
ALTER TABLE "RecurringEntry" ADD CONSTRAINT "RecurringEntry_direction_check" CHECK ("direction" IN ('OUT', 'IN'));
ALTER TABLE "RecurringEntry" ADD CONSTRAINT "RecurringEntry_dates_check" CHECK ("lastOn" >= "firstOn");
ALTER TABLE "RecurringLine" ADD CONSTRAINT "RecurringLine_one_side_check" CHECK ("debitCents" >= 0 AND "creditCents" >= 0 AND ("debitCents" > 0) <> ("creditCents" > 0));

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "RecurringEntry" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "RecurringEntry"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "RecurringLine" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "RecurringLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
