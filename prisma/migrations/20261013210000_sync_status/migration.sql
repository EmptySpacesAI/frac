-- What happened on each bank's last sync, kept where a person can see it
-- (sweep S46): the attempt's time and, when it went wrong, what went wrong.
-- Before this, a sync's errors lived in one browser's toast, and the
-- scheduled sync's only in CloudWatch — a revoked token showed as a feed
-- that had simply gone quiet.
--
-- And a lease on the workspace's sync (S43): "one sync per company at a time"
-- was an in-memory map, which neither a second ECS task during a deploy nor
-- the ops scripts could see. A sync claims it with a conditional UPDATE and
-- clears it when done; a lease older than 15 minutes is taken over, so a task
-- killed mid-sync doesn't hold it forever.
ALTER TABLE "WorkspaceSettings"
  ADD COLUMN "syncingSince" TIMESTAMP(3),
  ADD COLUMN "brexLastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "brexLastError" TEXT,
  ADD COLUMN "meowLastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "meowLastError" TEXT,
  ADD COLUMN "wiseLastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "wiseLastError" TEXT;
