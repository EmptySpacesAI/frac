-- OAuth for the MCP endpoint: an assistant (Claude, ChatGPT, Cursor) connects
-- by sending the person to a consent page instead of being handed a pasted
-- token. lib/oauth.ts; README → "AI access (MCP)".
--
-- Global tables, like "ApiToken" and "Session": they are read before any
-- workspace is scoped, so no row-level security here. The ledger rows a
-- connection reaches are still behind the workspace's policies. Only SHA-256
-- hashes of secrets, codes and tokens are stored.

-- A connection is an ApiToken row: the access token's hash in "tokenHash",
-- plus the refresh token's here. A row made on Settings has neither client
-- nor refresh token; an OAuth one has both.
ALTER TABLE "ApiToken" ADD COLUMN     "clientId" TEXT,
ADD COLUMN     "refreshExpiresAt" TIMESTAMP(3),
ADD COLUMN     "refreshTokenHash" TEXT,
ADD CONSTRAINT "ApiToken_oauth_check" CHECK (("clientId" IS NULL) = ("refreshTokenHash" IS NULL));

CREATE TABLE "OAuthClient" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "redirectUris" TEXT[],
    "secretHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connectedAt" TIMESTAMP(3),

    CONSTRAINT "OAuthClient_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OAuthCode" (
    "codeHash" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "tokenId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OAuthCode_pkey" PRIMARY KEY ("codeHash"),
    CONSTRAINT "OAuthCode_access_check" CHECK ("access" IN ('READ', 'WRITE'))
);

CREATE INDEX "OAuthCode_clientId_idx" ON "OAuthCode"("clientId");
CREATE INDEX "OAuthCode_expiresAt_idx" ON "OAuthCode"("expiresAt");
CREATE UNIQUE INDEX "ApiToken_refreshTokenHash_key" ON "ApiToken"("refreshTokenHash");
CREATE INDEX "ApiToken_clientId_idx" ON "ApiToken"("clientId");

ALTER TABLE "ApiToken" ADD CONSTRAINT "ApiToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OAuthCode" ADD CONSTRAINT "OAuthCode_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OAuthCode" ADD CONSTRAINT "OAuthCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OAuthCode" ADD CONSTRAINT "OAuthCode_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
