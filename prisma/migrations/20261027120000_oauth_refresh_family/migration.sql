-- OAuth hardening from the 2026-10-27 review. Small tables (one row per
-- connection, one per registration), so plain CREATE INDEX; lock_timeout
-- keeps a busy table from queueing every query behind it.
SET lock_timeout = '5s';

-- The secret every refresh token of a connection carries, hashed: a token
-- rotated away any number of times ago still finds its connection to revoke
-- (R-M6). Null until a connection's next refresh.
ALTER TABLE "ApiToken" ADD COLUMN "refreshFamilyHash" TEXT;
CREATE UNIQUE INDEX "ApiToken_refreshFamilyHash_key" ON "ApiToken"("refreshFamilyHash");

-- Registration is open: each one counts recent registrations and clears
-- lapsed ones, which scanned the table (R-M8).
CREATE INDEX "OAuthClient_createdAt_idx" ON "OAuthClient"("createdAt");
CREATE INDEX "OAuthClient_connectedAt_createdAt_idx" ON "OAuthClient"("connectedAt", "createdAt");

-- Pairs kept for a racing retry were never cleared; past the two-minute
-- window they are of use only to whoever reads the table (R-M7). Prisma's
-- timestamps are UTC without a zone, whatever the session's is.
UPDATE "ApiToken" SET "lastRefresh" = NULL
WHERE "lastRefresh" IS NOT NULL AND "rotatedAt" < (now() AT TIME ZONE 'UTC') - interval '2 minutes';
