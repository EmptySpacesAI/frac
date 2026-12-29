-- A bill's file and a waiting receipt are served back as themselves, like a
-- Document, so they get the checks Document has had from its first migration:
-- only the types a browser shows inertly, and no more than 10 MB. The upload
-- already reads the type from the file's bytes; this is the database's own
-- word on it. NOT VALID: new rows are held to it at once, and the rows already
-- there are vouched for in the next migration, without a long lock here.
SET lock_timeout = '5s';

ALTER TABLE "BillFile" ADD CONSTRAINT "BillFile_contentType_check" CHECK ("contentType" IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')) NOT VALID;
ALTER TABLE "BillFile" ADD CONSTRAINT "BillFile_sizeBytes_check" CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 10485760) NOT VALID;
ALTER TABLE "Receipt" ADD CONSTRAINT "Receipt_contentType_check" CHECK ("contentType" IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')) NOT VALID;
ALTER TABLE "Receipt" ADD CONSTRAINT "Receipt_sizeBytes_check" CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 10485760) NOT VALID;
