-- The CHECKs added NOT VALID (enum_checks, ramp, mercury, mercury_io) held
-- every row written since, but never vouched for the rows before them
-- (R-L101). VALIDATE scans each table under SHARE UPDATE EXCLUSIVE, which
-- blocks neither reads nor writes. A table with a row that breaks its check
-- is left unvalidated with a warning rather than failing the migration: a
-- failed migration stops every later deploy (P3009). Fix such rows, then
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
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', c.tbl, c.conname);
    EXCEPTION WHEN check_violation OR lock_not_available THEN
      RAISE WARNING 'Left NOT VALID: % on % (%)', c.conname, c.tbl, SQLERRM;
    END;
  END LOOP;
END $$;
