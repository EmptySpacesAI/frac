-- The mileage log (lib/mileage.ts). A new ledger table, so nothing already in the
-- books changes.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "MileageTrip" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "date" TIMESTAMP(3) NOT NULL,
    "purpose" TEXT NOT NULL,
    "fromPlace" TEXT NOT NULL,
    "toPlace" TEXT NOT NULL,
    "milesTenths" INTEGER NOT NULL,
    "journalEntryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MileageTrip_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MileageTrip_workspaceId_date_idx" ON "MileageTrip"("workspaceId", "date");

-- CreateIndex
CREATE INDEX "MileageTrip_workspaceId_journalEntryId_idx" ON "MileageTrip"("workspaceId", "journalEntryId");

-- AddForeignKey
ALTER TABLE "MileageTrip" ADD CONSTRAINT "MileageTrip_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MileageTrip" ADD CONSTRAINT "MileageTrip_workspaceId_journalEntryId_fkey" FOREIGN KEY ("workspaceId", "journalEntryId") REFERENCES "JournalEntry"("workspaceId", "id") ON DELETE SET NULL ("journalEntryId") ON UPDATE NO ACTION;

ALTER TABLE "MileageTrip" ADD CONSTRAINT "MileageTrip_miles_check" CHECK ("milesTenths" > 0);

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "MileageTrip" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "MileageTrip"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
