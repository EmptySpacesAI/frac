-- The Add trip form's own id for the trip it adds (lib/mileage.ts), so a save
-- sent again after a lost answer finds the first and adds no second. Nullable:
-- the release that is live, and every trip there already, has none.
SET lock_timeout = '5s';

ALTER TABLE "MileageTrip" ADD COLUMN "clientReference" TEXT;
