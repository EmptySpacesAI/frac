-- Deep review 2026-09-30: the schema findings. Hand-written — several of
-- these are things `prisma migrate dev` cannot express (a partial SET NULL,
-- CHECK constraints) or would get wrong (it never mentions RLS). Postgres runs
-- the file as one transaction. RLS policies survive ALTER COLUMN … TYPE and
-- the constraint changes below untouched; verify:rls checks that afterwards.
--
-- Before running this on the box: `ssh ubuntu@54.225.166.204 'sudo /usr/local/bin/books-backup'`.

-- ── H12: 64-bit money ───────────────────────────────────────────────────────
-- INTEGER tops out at 2,147,483,647 cents — $21.4M per line, or ¥21M / ₩21M /
-- Rp21M in native minor units, which a Wise balance can hit. Seconds at the
-- current table sizes; a rewrite of the table on a big one.
ALTER TABLE "JournalLine"
  ALTER COLUMN "debitCents"        TYPE BIGINT,
  ALTER COLUMN "creditCents"       TYPE BIGINT,
  ALTER COLUMN "nativeDebitCents"  TYPE BIGINT,
  ALTER COLUMN "nativeCreditCents" TYPE BIGINT;
ALTER TABLE "Transaction"
  ALTER COLUMN "amountCents" TYPE BIGINT;

-- ── M10: what a journal line may hold ───────────────────────────────────────
-- lib/journal.ts checks the same before writing; this is the backstop for a
-- raw statement or a future code path that doesn't.
ALTER TABLE "JournalLine"
  ADD CONSTRAINT "JournalLine_cents_check"
    CHECK ("debitCents" >= 0 AND "creditCents" >= 0 AND NOT ("debitCents" > 0 AND "creditCents" > 0)),
  ADD CONSTRAINT "JournalLine_native_check"
    CHECK (
      ("nativeDebitCents"  IS NULL OR "nativeDebitCents"  >= 0) AND
      ("nativeCreditCents" IS NULL OR "nativeCreditCents" >= 0) AND
      -- The currency and the amounts come together or not at all.
      (("nativeCurrency" IS NULL) = ("nativeDebitCents" IS NULL AND "nativeCreditCents" IS NULL AND "fxRateToUsd" IS NULL))
    );

-- ── L2: columns nothing reads ───────────────────────────────────────────────
-- CategoryRule.source was never written or read (every rule is LEARNED);
-- Account.brexAccountId and the two WorkspaceSettings account ids were only
-- ever set to null.
ALTER TABLE "CategoryRule" DROP COLUMN "source";
DROP INDEX "Account_workspaceId_brexAccountId_key";
ALTER TABLE "Account" DROP COLUMN "brexAccountId";
ALTER TABLE "WorkspaceSettings" DROP COLUMN "brexCardAccountId", DROP COLUMN "brexCashAccountId";

-- ── M34: the two remaining single-column ledger foreign keys ────────────────
-- A foreign-key check bypasses RLS, so a reference chosen from the browser
-- (reverseEntry's entryId; a transaction's entry) must carry workspaceId in
-- the key, like JournalLine's and CategoryRule's already do. SET NULL names
-- its column (Postgres 15+): a plain SET NULL would try to null workspaceId.
ALTER TABLE "JournalEntry" DROP CONSTRAINT "JournalEntry_reversesId_fkey";
DROP INDEX "JournalEntry_reversesId_key";
CREATE UNIQUE INDEX "JournalEntry_workspaceId_reversesId_key" ON "JournalEntry"("workspaceId", "reversesId");
ALTER TABLE "JournalEntry"
  ADD CONSTRAINT "JournalEntry_workspaceId_reversesId_fkey"
  FOREIGN KEY ("workspaceId", "reversesId") REFERENCES "JournalEntry"("workspaceId", "id")
  ON DELETE SET NULL ("reversesId") ON UPDATE NO ACTION;

ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_journalEntryId_fkey";
DROP INDEX "Transaction_journalEntryId_key";
CREATE UNIQUE INDEX "Transaction_workspaceId_journalEntryId_key" ON "Transaction"("workspaceId", "journalEntryId");
ALTER TABLE "Transaction"
  ADD CONSTRAINT "Transaction_workspaceId_journalEntryId_fkey"
  FOREIGN KEY ("workspaceId", "journalEntryId") REFERENCES "JournalEntry"("workspaceId", "id")
  ON DELETE SET NULL ("journalEntryId") ON UPDATE NO ACTION;
