-- Mercury's IO card: its charges, refunds and fees book onto 2020 Mercury IO
-- Card from the card's own account (lib/syncMercury.ts), on the same token as
-- the checking feed. The source check is NOT VALID as before: no scan of
-- existing rows.
SET lock_timeout = '5s';

-- When the IO card's whole history was first booked: from then on its
-- payments from checking book onto 2020, in a sync and in a rebuild alike.
ALTER TABLE "WorkspaceSettings" ADD COLUMN "mercuryCardSince" TIMESTAMP(3);

ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_source_check";
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_source_check"
  CHECK ("source" IN ('MANUAL', 'BREX_CARD', 'BREX_CASH', 'MEOW_CHECKING', 'WISE_BALANCE', 'CSV', 'RAMP_CARD', 'RAMP_PAYMENT', 'MERCURY_CHECKING', 'MERCURY_CARD')) NOT VALID;
