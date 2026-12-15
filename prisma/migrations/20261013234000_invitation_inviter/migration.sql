-- Who sent an invitation, shown to the person it's for (sweep S61). Anyone can
-- make a company with any name and invite any address as an owner; without
-- the inviter, "Acme Inc invited you" from a stranger looked like the
-- co-founder. Invitations also lapse now (30 days from when they were sent or
-- last renewed, lib/workspaces.ts) and can be declined.
ALTER TABLE "Invitation" ADD COLUMN "invitedByUserId" TEXT;

ALTER TABLE "Invitation"
  ADD CONSTRAINT "Invitation_invitedByUserId_fkey" FOREIGN KEY ("invitedByUserId")
  REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
