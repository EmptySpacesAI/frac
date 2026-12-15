-- Paperwork: a receipt, invoice or bill attached to a transaction.
-- lib/documents.ts; README → "Paperwork".
--
-- Two ledger tables, both under row-level security like every other: the
-- document's details, and its file in a table of its own so no query that
-- lists documents drags the bytes along. Both reference by composite
-- (workspaceId, id), since the transaction id arrives with the upload and a
-- foreign-key check bypasses RLS.

CREATE TABLE "Document" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "transactionId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id"),
    -- What lib/documents.ts accepts; anything else would be served as itself.
    CONSTRAINT "Document_contentType_check" CHECK ("contentType" IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')),
    CONSTRAINT "Document_sizeBytes_check" CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 10485760)
);

CREATE TABLE "DocumentContent" (
    "documentId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "bytes" BYTEA NOT NULL,

    CONSTRAINT "DocumentContent_pkey" PRIMARY KEY ("documentId")
);

CREATE INDEX "Document_workspaceId_transactionId_idx" ON "Document"("workspaceId", "transactionId");
CREATE UNIQUE INDEX "Document_workspaceId_id_key" ON "Document"("workspaceId", "id");
CREATE UNIQUE INDEX "DocumentContent_workspaceId_documentId_key" ON "DocumentContent"("workspaceId", "documentId");
CREATE UNIQUE INDEX "Transaction_workspaceId_id_key" ON "Transaction"("workspaceId", "id");

ALTER TABLE "Document" ADD CONSTRAINT "Document_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Document" ADD CONSTRAINT "Document_workspaceId_transactionId_fkey" FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DocumentContent" ADD CONSTRAINT "DocumentContent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DocumentContent" ADD CONSTRAINT "DocumentContent_workspaceId_documentId_fkey" FOREIGN KEY ("workspaceId", "documentId") REFERENCES "Document"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security, as on every ledger table (ENABLE, never FORCE — the
-- owner role must still run migrations and pg_dump).
ALTER TABLE "Document" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Document"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());

ALTER TABLE "DocumentContent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "DocumentContent"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
