-- One trip per reference in a company. CREATE INDEX CONCURRENTLY can't run
-- beside another statement, so this file is that alone, with no SET
-- lock_timeout before it: building it this way doesn't hold writers up.
CREATE UNIQUE INDEX CONCURRENTLY "MileageTrip_workspaceId_clientReference_key" ON "MileageTrip"("workspaceId", "clientReference");
