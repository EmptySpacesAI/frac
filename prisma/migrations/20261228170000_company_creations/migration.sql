-- When each person made a company (lib/workspaces.ts), so that how many they
-- make in a day can be limited. A company's own row can't count them: it goes
-- when the company is deleted, and someone who deleted theirs and made another
-- would never reach a limit. Global: no workspaceId, so no row-level security.
-- The release before this one never reads or writes the table.
SET lock_timeout = '5s';

CREATE TABLE "CompanyCreation" (
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyCreation_pkey" PRIMARY KEY ("userId", "createdAt")
);

ALTER TABLE "CompanyCreation" ADD CONSTRAINT "CompanyCreation_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
