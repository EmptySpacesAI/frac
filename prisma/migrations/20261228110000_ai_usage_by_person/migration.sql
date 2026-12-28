-- The daily AI limit, counted for a person and for the whole server as well
-- as for a company (lib/ai/usage.ts). A company's count goes when the company
-- is deleted, so someone who deleted theirs and made another began the day
-- again; these two don't. Both are global: no workspaceId, no row-level
-- security, and no foreign key, so that nothing deleted takes a count with it.
SET lock_timeout = '5s';

CREATE TABLE "AiUserUsage" (
    "userId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AiUserUsage_pkey" PRIMARY KEY ("userId", "day")
);

CREATE TABLE "AiServerUsage" (
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AiServerUsage_pkey" PRIMARY KEY ("day")
);
