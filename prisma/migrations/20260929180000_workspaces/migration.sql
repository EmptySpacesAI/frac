-- Workspaces + row-level security. README → "Workspaces and row-level security"
-- explains the design; this file is the one place the policies are written down,
-- because Prisma does not manage them and `migrate diff` will never mention them.
--
-- The books that already exist become workspace "rebase", and every existing user
-- an OWNER of it. On an empty database no workspace is created.
--
-- Postgres runs this whole script as one transaction: if any statement fails,
-- nothing here is applied and the old schema is untouched.

-- ── 1. Workspace + Membership ───────────────────────────────────────────────

CREATE TABLE "Workspace" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Workspace_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Membership" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Workspace_slug_key" ON "Workspace"("slug");
CREATE INDEX "Membership_workspaceId_idx" ON "Membership"("workspaceId");
CREATE UNIQUE INDEX "Membership_userId_workspaceId_key" ON "Membership"("userId", "workspaceId");

-- ── 2. Adopt the existing books as workspace "rebase" ───────────────────────

INSERT INTO "Workspace" ("id", "name", "slug", "updatedAt")
SELECT gen_random_uuid()::text, 'Rebase', 'rebase', CURRENT_TIMESTAMP
WHERE EXISTS (SELECT 1 FROM "Account")
   OR EXISTS (SELECT 1 FROM "JournalEntry")
   OR EXISTS (SELECT 1 FROM "Transaction")
   OR EXISTS (SELECT 1 FROM "AppSettings")
   OR EXISTS (SELECT 1 FROM "User");

INSERT INTO "Membership" ("id", "userId", "workspaceId", "role")
SELECT gen_random_uuid()::text, u."id", w."id", 'OWNER'
FROM "User" u CROSS JOIN "Workspace" w
WHERE w."slug" = 'rebase';

-- ── 3. workspaceId on every ledger table: add, backfill, then enforce ────────
--
-- The workspace the current transaction is scoped to — lib/db.ts sets
-- `app.workspace_id` with SET LOCAL semantics. NULL when unscoped: never set on
-- this connection, or '' once a previous transaction's setting has expired.
-- Every ledger column defaults to it, so an insert never names a workspace and
-- cannot name the wrong one; unscoped, the NOT NULL rejects the row. The RLS
-- policies in section 7 compare against it too.
CREATE FUNCTION current_workspace_id() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.workspace_id', true), '') $$;

ALTER TABLE "Account"      ADD COLUMN "workspaceId" TEXT;
ALTER TABLE "JournalEntry" ADD COLUMN "workspaceId" TEXT;
ALTER TABLE "JournalLine"  ADD COLUMN "workspaceId" TEXT;
ALTER TABLE "Transaction"  ADD COLUMN "workspaceId" TEXT;

UPDATE "Account"      SET "workspaceId" = (SELECT "id" FROM "Workspace" WHERE "slug" = 'rebase');
UPDATE "JournalEntry" SET "workspaceId" = (SELECT "id" FROM "Workspace" WHERE "slug" = 'rebase');
UPDATE "JournalLine"  SET "workspaceId" = (SELECT "id" FROM "Workspace" WHERE "slug" = 'rebase');
UPDATE "Transaction"  SET "workspaceId" = (SELECT "id" FROM "Workspace" WHERE "slug" = 'rebase');

ALTER TABLE "Account"      ALTER COLUMN "workspaceId" SET NOT NULL, ALTER COLUMN "workspaceId" SET DEFAULT current_workspace_id();
ALTER TABLE "JournalEntry" ALTER COLUMN "workspaceId" SET NOT NULL, ALTER COLUMN "workspaceId" SET DEFAULT current_workspace_id();
ALTER TABLE "JournalLine"  ALTER COLUMN "workspaceId" SET NOT NULL, ALTER COLUMN "workspaceId" SET DEFAULT current_workspace_id();
ALTER TABLE "Transaction"  ALTER COLUMN "workspaceId" SET NOT NULL, ALTER COLUMN "workspaceId" SET DEFAULT current_workspace_id();

-- ── 4. AppSettings → WorkspaceSettings, keeping the stored bank credentials ──
--
-- Renamed in place rather than dropped and recreated (which is what
-- `prisma migrate dev` would have generated): this table holds the live Brex,
-- Meow and Wise tokens.

ALTER TABLE "AppSettings" RENAME TO "WorkspaceSettings";
ALTER TABLE "WorkspaceSettings" ADD COLUMN "workspaceId" TEXT;
UPDATE "WorkspaceSettings"
   SET "workspaceId" = (SELECT "id" FROM "Workspace" WHERE "slug" = 'rebase')
 WHERE "id" = 'default';
-- Only the 'default' singleton was ever read or written; nothing else is reachable.
DELETE FROM "WorkspaceSettings" WHERE "workspaceId" IS NULL;
ALTER TABLE "WorkspaceSettings" DROP CONSTRAINT "AppSettings_pkey";
ALTER TABLE "WorkspaceSettings" DROP COLUMN "id";
ALTER TABLE "WorkspaceSettings" ALTER COLUMN "workspaceId" SET NOT NULL, ALTER COLUMN "workspaceId" SET DEFAULT current_workspace_id();
ALTER TABLE "WorkspaceSettings" ADD CONSTRAINT "WorkspaceSettings_pkey" PRIMARY KEY ("workspaceId");

-- ── 5. Uniqueness and indexes become per-workspace ──────────────────────────

ALTER TABLE "JournalLine" DROP CONSTRAINT "JournalLine_accountId_fkey";
ALTER TABLE "JournalLine" DROP CONSTRAINT "JournalLine_journalEntryId_fkey";

DROP INDEX "Account_brexAccountId_key";
DROP INDEX "Account_code_key";
DROP INDEX "Account_type_idx";
DROP INDEX "JournalEntry_date_idx";
DROP INDEX "JournalLine_accountId_idx";
DROP INDEX "Transaction_date_idx";
DROP INDEX "Transaction_externalId_key";
DROP INDEX "Transaction_source_idx";

CREATE INDEX "Account_workspaceId_type_idx" ON "Account"("workspaceId", "type");
CREATE UNIQUE INDEX "Account_workspaceId_code_key" ON "Account"("workspaceId", "code");
CREATE UNIQUE INDEX "Account_workspaceId_brexAccountId_key" ON "Account"("workspaceId", "brexAccountId");
CREATE UNIQUE INDEX "Account_workspaceId_id_key" ON "Account"("workspaceId", "id");
CREATE INDEX "JournalEntry_workspaceId_date_idx" ON "JournalEntry"("workspaceId", "date");
CREATE UNIQUE INDEX "JournalEntry_workspaceId_id_key" ON "JournalEntry"("workspaceId", "id");
CREATE INDEX "JournalLine_workspaceId_accountId_idx" ON "JournalLine"("workspaceId", "accountId");
CREATE INDEX "Transaction_workspaceId_date_idx" ON "Transaction"("workspaceId", "date");
CREATE INDEX "Transaction_workspaceId_source_idx" ON "Transaction"("workspaceId", "source");
CREATE UNIQUE INDEX "Transaction_workspaceId_externalId_key" ON "Transaction"("workspaceId", "externalId");

-- ── 6. Foreign keys ─────────────────────────────────────────────────────────
--
-- JournalLine's two are composite so a line can never point into another
-- workspace: foreign-key checks bypass RLS, so the workspaceId has to be part of
-- the key itself.

ALTER TABLE "Account" ADD CONSTRAINT "Account_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_workspaceId_journalEntryId_fkey" FOREIGN KEY ("workspaceId", "journalEntryId") REFERENCES "JournalEntry"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceSettings" ADD CONSTRAINT "WorkspaceSettings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── 7. Row-level security ───────────────────────────────────────────────────
--
-- A row is visible and writable only inside a transaction scoped to its
-- workspace. Unscoped, current_workspace_id() is NULL, which matches no row — so
-- a query that forgot its scope returns nothing rather than everyone's books.
--
-- ENABLE, deliberately not FORCE: the table owner (`books`) is exempt, and that
-- is what keeps migrations and the nightly pg_dump working. The app therefore
-- must never connect as the owner — it connects as `books_app`, and lib/db.ts
-- refuses to run a scoped query if it finds itself connected as a role that
-- would bypass these policies.

ALTER TABLE "Account"           ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JournalEntry"      ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JournalLine"       ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Transaction"       ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WorkspaceSettings" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "workspace_isolation" ON "Account"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
CREATE POLICY "workspace_isolation" ON "JournalEntry"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
CREATE POLICY "workspace_isolation" ON "JournalLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
CREATE POLICY "workspace_isolation" ON "Transaction"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
CREATE POLICY "workspace_isolation" ON "WorkspaceSettings"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
