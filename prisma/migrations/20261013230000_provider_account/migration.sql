-- Which of a bank's own accounts a feed row came from: Brex's cash account,
-- Meow's deposit account. Every Brex cash account books to 1010 and every
-- Meow one to 1020, so a move between two of them is an outflow and an inflow
-- on the same ledger account, which the transfer matcher used to refuse — and
-- which then sat as phantom expense and income (sweep S12). Two halves on the
-- same ledger account pair when this differs.
ALTER TABLE "Transaction" ADD COLUMN "providerAccountId" TEXT;

-- Brex cash rows carry it in their payload; Meow's never stored it, so those
-- start from the next sync.
UPDATE "Transaction"
SET "providerAccountId" = ("rawPayload"::jsonb ->> 'cash_account_id')
WHERE "source" = 'BREX_CASH' AND "rawPayload" IS NOT NULL AND "rawPayload" LIKE '{%';
