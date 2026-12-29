-- Deleting a user sets Invitation.invitedByUserId to NULL on what they sent,
-- and a former owner's invitations are withdrawn by it; without an index each
-- scanned the table. Built CONCURRENTLY, so invitations can be written while
-- it builds, and so this statement is the file's only one: it can't share a
-- transaction, which is also why there is no SET lock_timeout before it (it
-- waits for no lock that stalls a query behind it).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Invitation_invitedByUserId_idx" ON "Invitation"("invitedByUserId");
