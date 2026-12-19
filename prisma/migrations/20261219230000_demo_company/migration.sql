-- The one company anyone may read without signing in (lib/auth/workspace.ts →
-- the demo visitor). A flag only the seed sets, not a slug or a name: a real
-- company called "Demo" must never be it. At most one, by the partial index.
SET lock_timeout = '5s';

ALTER TABLE "Workspace" ADD COLUMN "isDemo" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Workspace_isDemo_key" ON "Workspace" ("isDemo") WHERE "isDemo";
