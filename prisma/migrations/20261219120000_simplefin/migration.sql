-- SimpleFIN Bridge (lib/simplefin.ts): the access URL, encrypted like the
-- other bank credentials, the sync's cursor and last attempt, and which
-- ledger account each SimpleFIN account feeds (lib/syncSimplefin.ts). One row
-- per company; every column nullable, so the table isn't rewritten.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings"
  ADD COLUMN "simplefinAccessUrl" TEXT,
  ADD COLUMN "simplefinLastSyncAt" TIMESTAMP(3),
  ADD COLUMN "simplefinLastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "simplefinLastError" TEXT,
  ADD COLUMN "simplefinAccounts" JSONB;

-- The allowed sources gain SIMPLEFIN (lib/types.ts → TXN_SOURCES). NOT VALID,
-- so adding it reads no rows; then validated, which scans without blocking
-- reads or writes. Every row already passed the list this one extends. A
-- validation that can't get its lock leaves the check NOT VALID with a
-- warning, as 20261027123000_validate_checks does: it still holds every new
-- row, and a failed migration would stop every later deploy.
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_source_check";
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_source_check"
  CHECK ("source" IN ('MANUAL', 'BREX_CARD', 'BREX_CASH', 'MEOW_CHECKING', 'WISE_BALANCE', 'CSV', 'RAMP_CARD', 'RAMP_PAYMENT', 'MERCURY_CHECKING', 'MERCURY_CARD', 'SIMPLEFIN')) NOT VALID;
DO $$
BEGIN
  ALTER TABLE "Transaction" VALIDATE CONSTRAINT "Transaction_source_check";
EXCEPTION WHEN check_violation OR lock_not_available THEN
  RAISE WARNING 'Left NOT VALID: Transaction_source_check (%)', SQLERRM;
END $$;
