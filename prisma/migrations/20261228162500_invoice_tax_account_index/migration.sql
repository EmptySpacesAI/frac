-- Deleting an account checks the invoices that collect tax into it; without
-- this each delete scanned the table. Built CONCURRENTLY, so invoices can be
-- written while it builds, and so this statement is the file's only one: it
-- can't share a transaction, which is also why there is no SET lock_timeout
-- before it (it waits for no lock that stalls a query behind it).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Invoice_workspaceId_taxAccountId_idx" ON "Invoice"("workspaceId", "taxAccountId");
