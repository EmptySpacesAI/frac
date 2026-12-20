-- The home office deduction (lib/homeOffice.ts). A new ledger table, so nothing
-- already in the books changes.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "HomeOffice" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "year" INTEGER NOT NULL,
    "basis" TEXT NOT NULL,
    "person" TEXT NOT NULL DEFAULT '',
    "method" TEXT NOT NULL,
    "officeSqft" INTEGER NOT NULL,
    "homeSqft" INTEGER,
    "startedOn" TIMESTAMP(3),
    "endedOn" TIMESTAMP(3),
    "costs" JSONB NOT NULL DEFAULT '{}',
    "itemizes" BOOLEAN NOT NULL DEFAULT false,
    "carriedInCents" BIGINT NOT NULL DEFAULT 0,
    "incomeCents" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HomeOffice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HomeOffice_workspaceId_year_person_key" ON "HomeOffice"("workspaceId", "year", "person");

-- AddForeignKey
ALTER TABLE "HomeOffice" ADD CONSTRAINT "HomeOffice_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "HomeOffice" ADD CONSTRAINT "HomeOffice_check" CHECK (
  (("basis" = 'PARTNER' AND "person" <> '') OR ("basis" = 'SCHEDULE_C' AND "person" = ''))
  AND "officeSqft" > 0 AND "carriedInCents" >= 0
  AND ("method" = 'SIMPLIFIED' OR ("method" = 'ACTUAL' AND "homeSqft" IS NOT NULL AND "homeSqft" >= "officeSqft"))
);

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "HomeOffice" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "HomeOffice"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
