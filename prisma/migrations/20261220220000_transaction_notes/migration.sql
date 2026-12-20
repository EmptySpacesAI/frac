-- Notes people leave each other on a transaction (lib/notes.ts). Beside the
-- books, never in them: nothing here changes an amount. The release before
-- this one never reads the table, and deletes a transaction as it always has:
-- its notes go with it by the cascade.
SET lock_timeout = '5s';

CREATE TABLE "TransactionNote" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "transactionId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "userId" TEXT,
    "who" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "client" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransactionNote_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TransactionNote_via_check" CHECK ("via" IN ('web', 'assistant')),
    CONSTRAINT "TransactionNote_body_check" CHECK (char_length("body") BETWEEN 1 AND 2000)
);

CREATE INDEX "TransactionNote_workspaceId_transactionId_createdAt_idx" ON "TransactionNote"("workspaceId", "transactionId", "createdAt");

ALTER TABLE "TransactionNote" ADD CONSTRAINT "TransactionNote_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TransactionNote" ADD CONSTRAINT "TransactionNote_workspaceId_transactionId_fkey"
    FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TransactionNote" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "TransactionNote"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
