-- Ramp, the fourth feed: a developer app's client-credentials pair, the
-- entity when the Ramp business has several, the sync cursor and the last
-- attempt, as the other banks have. See lib/ramp.ts and lib/syncRamp.ts. The
-- secret is ciphertext (lib/settings.ts → SECRET_FIELDS).
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampClientId" TEXT;
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampClientSecret" TEXT;
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampEntityId" TEXT;
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampLastSyncAt" TIMESTAMP(3);
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampLastAttemptAt" TIMESTAMP(3);
ALTER TABLE "WorkspaceSettings" ADD COLUMN "rampLastError" TEXT;

-- Its two sources: card charges, refunds and cashback, and payments onto the
-- card (lib/feedSigns.ts). NOT VALID as before: no scan of existing rows.
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_source_check";
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_source_check"
  CHECK ("source" IN ('MANUAL', 'BREX_CARD', 'BREX_CASH', 'MEOW_CHECKING', 'WISE_BALANCE', 'CSV', 'RAMP_CARD', 'RAMP_PAYMENT')) NOT VALID;
