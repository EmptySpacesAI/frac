-- Refresh-token rotation with a grace window and reuse detection (sweep S23).
-- A refresh replaced the stored hash at once, so a second refresh with the
-- same token — two parallel tool calls after the hourly expiry, or a retry
-- after a lost response while Aurora woke — got invalid_grant, and the MCP
-- SDK's answer to that is "sign in again". The previous token now gets the
-- same new pair back for two minutes (from "lastRefresh", encrypted like the
-- bank tokens); after that, presenting it means someone else may hold it,
-- and the connection is revoked (RFC 9700 §4.14.2).
ALTER TABLE "ApiToken"
  ADD COLUMN "prevRefreshTokenHash" TEXT,
  ADD COLUMN "rotatedAt" TIMESTAMP(3),
  ADD COLUMN "lastRefresh" TEXT;

CREATE UNIQUE INDEX "ApiToken_prevRefreshTokenHash_key" ON "ApiToken"("prevRefreshTokenHash");
