-- A caller's own reference for a hand entry, unique per company, so a retried
-- MCP call returns the entry it already booked (sweep S70). NULLs don't collide.
ALTER TABLE "JournalEntry" ADD COLUMN "clientReference" TEXT;
CREATE UNIQUE INDEX "JournalEntry_workspaceId_clientReference_key" ON "JournalEntry"("workspaceId", "clientReference");
