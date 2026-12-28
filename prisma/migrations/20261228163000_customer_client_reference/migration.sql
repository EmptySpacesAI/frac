-- The New customer form's own id for the customer it adds (lib/invoices.ts),
-- so a save sent again after a lost answer finds the first and adds no second.
-- Nullable: the release that is live, and every customer there already, has none.
SET lock_timeout = '5s';

ALTER TABLE "Customer" ADD COLUMN "clientReference" TEXT;
