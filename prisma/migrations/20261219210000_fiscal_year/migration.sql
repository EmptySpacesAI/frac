-- The month a company's fiscal year starts in (lib/fiscalYear.ts): January for
-- every existing company, which is what the reports assumed. A constant
-- default on a new column rewrites nothing.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "fiscalYearStartMonth" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "WorkspaceSettings" ADD CONSTRAINT "WorkspaceSettings_fiscalYearStartMonth_check"
  CHECK ("fiscalYearStartMonth" BETWEEN 1 AND 12);
