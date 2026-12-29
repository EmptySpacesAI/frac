-- Vouches for the rows that were there before the checks on BillFile and
-- Receipt. VALIDATE scans under SHARE UPDATE EXCLUSIVE, which blocks neither
-- reads nor writes. A table with a row that breaks its check is left
-- unvalidated with a warning rather than failing the migration: a failed
-- migration stops every later deploy (P3009). Fix such rows, then
-- `ALTER TABLE … VALIDATE CONSTRAINT …` by hand.
SET lock_timeout = '5s';

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'c' AND NOT convalidated AND connamespace = 'public'::regnamespace
      AND conname IN ('BillFile_contentType_check', 'BillFile_sizeBytes_check', 'Receipt_contentType_check', 'Receipt_sizeBytes_check')
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', c.tbl, c.conname);
    EXCEPTION WHEN check_violation OR lock_not_available THEN
      RAISE WARNING 'Left NOT VALID: % on % (%)', c.conname, c.tbl, SQLERRM;
    END;
  END LOOP;
END $$;
