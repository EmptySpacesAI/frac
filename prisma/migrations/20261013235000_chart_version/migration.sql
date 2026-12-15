-- Which default accounts a company has been offered (lib/workspaces.ts
-- CHART_VERSION). 0 for every existing company: the next seed adds the
-- defaults introduced at version 1 once, then never re-adds a deleted one.
ALTER TABLE "WorkspaceSettings" ADD COLUMN "chartVersion" INTEGER NOT NULL DEFAULT 0;
