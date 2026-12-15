-- What had landed in the closed period before a close was extended: the
-- extension starts its own count from then, and the earlier late postings
-- moved filed numbers all the same (R-L45). One row per company.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "booksLandedCarried" INTEGER NOT NULL DEFAULT 0;
