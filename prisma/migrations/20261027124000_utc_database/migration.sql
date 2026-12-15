-- The timestamp columns are `timestamp without time zone`, read and written
-- by Prisma as UTC; a raw `now()` written into one (syncWorkspace, rules) is
-- the session's local time, which is UTC only because nobody changed the
-- default (R-L102). Pinned on the database, for every new session. Only its
-- owner may: anyone else gets a notice, not a failed migration.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Not the owner of %: set its timezone to UTC by hand (ALTER DATABASE % SET timezone TO ''UTC'')', current_database(), current_database();
END $$;
