-- A bank account the feeds don't reach (Mercury, SVB, Chase…) can be marked
-- as one, so its money counts as cash: cash on hand, runway, the cash-flow
-- statement, and "paid from" in Add transaction (sweep S7). The feeds' own
-- accounts — Brex 1010, Meow 1020, Wise's 1030–1069 band and 1090 clearing —
-- are cash by their code as well (lib/accounts.ts → isCashAccount), and are
-- marked here so the flag reads true for every cash account on the chart.
ALTER TABLE "Account" ADD COLUMN "isCash" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Account" SET "isCash" = true
WHERE "type" = 'ASSET'
  AND ("code" IN ('1010', '1020', '1090') OR "code" ~ '^10[3-6][0-9]$');
