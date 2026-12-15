-- Mercury, the fifth feed: an API token, the sync cursor and the last
-- attempt, as the other banks have. See lib/mercury.ts and lib/syncMercury.ts.
-- The token is ciphertext (lib/settings.ts → SECRET_FIELDS).
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "mercuryApiToken" TEXT;
ALTER TABLE "WorkspaceSettings" ADD COLUMN "mercuryLastSyncAt" TIMESTAMP(3);
ALTER TABLE "WorkspaceSettings" ADD COLUMN "mercuryLastAttemptAt" TIMESTAMP(3);
ALTER TABLE "WorkspaceSettings" ADD COLUMN "mercuryLastError" TEXT;

-- Its source: checking and savings rows (lib/feedSigns.ts). NOT VALID as
-- before: no scan of existing rows.
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_source_check";
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_source_check"
  CHECK ("source" IN ('MANUAL', 'BREX_CARD', 'BREX_CASH', 'MEOW_CHECKING', 'WISE_BALANCE', 'CSV', 'RAMP_CARD', 'RAMP_PAYMENT', 'MERCURY_CHECKING')) NOT VALID;
