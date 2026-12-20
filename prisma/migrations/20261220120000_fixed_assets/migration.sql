-- Equipment, vehicles and depreciation (lib/assets.ts). A new ledger table, so
-- nothing already in the books changes.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "FixedAsset" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "costCents" BIGINT NOT NULL,
    "salvageCents" BIGINT NOT NULL DEFAULT 0,
    "method" TEXT NOT NULL,
    "lifeMonths" INTEGER,
    "inServiceOn" TIMESTAMP(3) NOT NULL,
    "openingDepreciationCents" BIGINT NOT NULL DEFAULT 0,
    "depreciateFrom" TIMESTAMP(3),
    "disposedOn" TIMESTAMP(3),
    "proceedsCents" BIGINT,
    "assetAccountId" TEXT NOT NULL,
    "accumulatedAccountId" TEXT,
    "expenseAccountId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FixedAsset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FixedAsset_workspaceId_assetAccountId_idx" ON "FixedAsset"("workspaceId", "assetAccountId");

-- CreateIndex
CREATE INDEX "FixedAsset_workspaceId_accumulatedAccountId_idx" ON "FixedAsset"("workspaceId", "accumulatedAccountId");

-- CreateIndex
CREATE INDEX "FixedAsset_workspaceId_expenseAccountId_idx" ON "FixedAsset"("workspaceId", "expenseAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "FixedAsset_workspaceId_id_key" ON "FixedAsset"("workspaceId", "id");

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_workspaceId_assetAccountId_fkey" FOREIGN KEY ("workspaceId", "assetAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_workspaceId_accumulatedAccountId_fkey" FOREIGN KEY ("workspaceId", "accumulatedAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_workspaceId_expenseAccountId_fkey" FOREIGN KEY ("workspaceId", "expenseAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;


ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_terms_check" CHECK (
  "costCents" > 0 AND "salvageCents" BETWEEN 0 AND "costCents"
  AND "openingDepreciationCents" BETWEEN 0 AND "costCents" - "salvageCents"
  AND (
    ("method" = 'STRAIGHT_LINE' AND "lifeMonths" IS NOT NULL AND "lifeMonths" BETWEEN 1 AND 1200 AND "accumulatedAccountId" IS NOT NULL AND "expenseAccountId" IS NOT NULL)
    OR ("method" = 'NONE' AND "lifeMonths" IS NULL)
  )
);
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_disposal_check" CHECK (
  ("disposedOn" IS NULL) = ("proceedsCents" IS NULL)
  AND ("disposedOn" IS NULL OR ("disposedOn" >= "inServiceOn" AND "proceedsCents" >= 0))
);

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "FixedAsset" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "FixedAsset"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
