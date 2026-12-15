-- An upload link attaches one file (R-L15): the links are signed, not
-- stored, so a used one is remembered here until it would have lapsed. A
-- new, empty, global table — no workspaceId, so no row-level security.
SET lock_timeout = '5s';

CREATE TABLE "UploadLinkUse" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UploadLinkUse_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "UploadLinkUse_expiresAt_idx" ON "UploadLinkUse"("expiresAt");
