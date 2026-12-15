-- Deleting a user or a company cascades to their OAuth codes; without these
-- each delete scanned the table (A1-27).
CREATE INDEX "OAuthCode_userId_idx" ON "OAuthCode"("userId");
CREATE INDEX "OAuthCode_workspaceId_idx" ON "OAuthCode"("workspaceId");
