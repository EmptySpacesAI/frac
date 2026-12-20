-- A monthly budget per income or expense account, per fiscal year (lib/budget.ts).
-- A ledger table: row-level security like every other, and a composite foreign
-- key to the account, whose id comes from the browser.
SET lock_timeout = '5s';

CREATE TABLE "BudgetLine" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "year" INTEGER NOT NULL,
    "accountId" TEXT NOT NULL,
    "monthlyCents" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BudgetLine_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BudgetLine_monthlyCents_check" CHECK ("monthlyCents" > 0)
);

CREATE UNIQUE INDEX "BudgetLine_workspaceId_year_accountId_key" ON "BudgetLine"("workspaceId", "year", "accountId");
CREATE INDEX "BudgetLine_workspaceId_accountId_idx" ON "BudgetLine"("workspaceId", "accountId");

ALTER TABLE "BudgetLine" ADD CONSTRAINT "BudgetLine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BudgetLine" ADD CONSTRAINT "BudgetLine_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BudgetLine" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "BudgetLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
