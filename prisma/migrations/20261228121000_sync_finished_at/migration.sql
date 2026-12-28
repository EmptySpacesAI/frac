-- When a workspace's last sync let go of its lease (lib/syncWorkspace.ts →
-- withSyncLock). Nullable, and the release before this one neither reads nor
-- writes it.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "syncFinishedAt" TIMESTAMP(3);
