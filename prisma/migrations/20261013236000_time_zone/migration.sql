-- The company's time zone (lib/period.ts DEFAULT_TIME_ZONE): bank timestamps
-- are booked on the day they fell there, not in UTC (sweep S36).
ALTER TABLE "WorkspaceSettings" ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'America/New_York';
