SET lock_timeout = '5s';

-- A line a person moved back to Uncategorized, to wait there: the post-sync
-- pass leaves it (lib/categorize/recategorize.ts). With a default, so the
-- release that is live keeps inserting lines without naming the column, and
-- adding it rewrites no rows.
ALTER TABLE "JournalLine" ADD COLUMN "keptUncategorized" BOOLEAN NOT NULL DEFAULT false;
