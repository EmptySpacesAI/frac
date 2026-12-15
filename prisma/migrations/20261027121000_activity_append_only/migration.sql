-- The activity log is append-only for the app: books_app wrote it with the
-- same UPDATE and DELETE the default privileges hand it on every table, so
-- anyone running as the app could rewrite who changed the books (R-M10).
-- Deleting a company still empties it: a foreign key's cascade runs as the
-- table's owner. Guarded like 20261014121000, for a database set up without
-- the two roles.
SET lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'books_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "ActivityEvent" FROM books_app;
  END IF;
END
$$;
