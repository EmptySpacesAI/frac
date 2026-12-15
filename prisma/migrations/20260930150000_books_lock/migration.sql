-- The date through which a workspace's books are closed, and when that was
-- decided. See lib/lock.ts.
ALTER TABLE "WorkspaceSettings" ADD COLUMN "booksLockedThrough" TIMESTAMP(3);
ALTER TABLE "WorkspaceSettings" ADD COLUMN "booksLockedAt" TIMESTAMP(3);
