-- The default privileges hand books_app every table books creates — and
-- `prisma migrate deploy`, running as books, created _prisma_migrations. The
-- runtime role could rewrite the record of which migrations ran (A1-24).
-- Nothing in the app reads it. Guarded, for a database set up without the
-- two roles, and for Prisma's shadow database, where migrations are replayed
-- with no _prisma_migrations table at all.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'books_app')
     AND to_regclass('"_prisma_migrations"') IS NOT NULL THEN
    REVOKE ALL ON TABLE "_prisma_migrations" FROM books_app;
  END IF;
END
$$;
