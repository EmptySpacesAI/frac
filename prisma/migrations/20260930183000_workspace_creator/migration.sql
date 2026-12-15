-- Who created a workspace, so it can be their default over one they were
-- merely invited into (deep review M32). Backfilled with the earliest OWNER
-- membership, which is how every existing workspace got its first owner.
-- Not a foreign key: a deleted user leaves the workspace to its other owners
-- with the id as history, not a cascade.
ALTER TABLE "Workspace" ADD COLUMN "createdByUserId" TEXT;
UPDATE "Workspace" w
   SET "createdByUserId" = (
     SELECT m."userId" FROM "Membership" m
      WHERE m."workspaceId" = w."id" AND m."role" = 'OWNER'
      ORDER BY m."createdAt" ASC LIMIT 1
   );
