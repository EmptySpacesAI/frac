-- What each bank last said its balance was, per ledger account, so the books
-- can be checked against the bank (sweep S9): { "<accountId>": { "cents":
-- <minor units in the account's currency>, "currency": "USD", "asOf": "<ISO>" } }.
-- Written by every sync that can see a balance (Brex cash accounts, Wise
-- balances); read by lib/reconcile.ts.
ALTER TABLE "WorkspaceSettings" ADD COLUMN "reportedBalances" JSONB;
