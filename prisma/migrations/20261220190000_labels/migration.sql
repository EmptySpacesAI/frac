-- Classes, locations and tags (lib/labels.ts): one list of labels of three
-- kinds, a class and a location on the transaction, and tags beside it.
SET lock_timeout = '5s';

CREATE TABLE "Label" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Label_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Label_kind_check" CHECK ("kind" IN ('CLASS', 'LOCATION', 'TAG')),
    CONSTRAINT "Label_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 60)
);
CREATE UNIQUE INDEX "Label_workspaceId_id_key" ON "Label"("workspaceId", "id");
-- "Retail" and "retail" are one class. Prisma can't describe an index on an
-- expression, so schema.prisma only says so in words.
CREATE UNIQUE INDEX "Label_workspaceId_kind_name_key" ON "Label"("workspaceId", "kind", lower("name"));
ALTER TABLE "Label" ADD CONSTRAINT "Label_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "TransactionTag" (
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "transactionId" TEXT NOT NULL,
    "labelId" TEXT NOT NULL,

    CONSTRAINT "TransactionTag_pkey" PRIMARY KEY ("transactionId","labelId")
);
CREATE INDEX "TransactionTag_workspaceId_transactionId_idx" ON "TransactionTag"("workspaceId", "transactionId");
CREATE INDEX "TransactionTag_workspaceId_labelId_idx" ON "TransactionTag"("workspaceId", "labelId");
-- Composite, like every browser-chosen reference: a foreign-key check bypasses RLS.
ALTER TABLE "TransactionTag" ADD CONSTRAINT "TransactionTag_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TransactionTag" ADD CONSTRAINT "TransactionTag_workspaceId_transactionId_fkey" FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TransactionTag" ADD CONSTRAINT "TransactionTag_workspaceId_labelId_fkey" FOREIGN KEY ("workspaceId", "labelId") REFERENCES "Label"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Transaction" ADD COLUMN "classId" TEXT, ADD COLUMN "locationId" TEXT;
CREATE INDEX "Transaction_workspaceId_classId_idx" ON "Transaction"("workspaceId", "classId");
CREATE INDEX "Transaction_workspaceId_locationId_idx" ON "Transaction"("workspaceId", "locationId");
-- SET NULL on the one column: on both, deleting a label would null workspaceId too.
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_workspaceId_classId_fkey" FOREIGN KEY ("workspaceId", "classId") REFERENCES "Label"("workspaceId", "id") ON DELETE SET NULL ("classId") ON UPDATE NO ACTION;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_workspaceId_locationId_fkey" FOREIGN KEY ("workspaceId", "locationId") REFERENCES "Label"("workspaceId", "id") ON DELETE SET NULL ("locationId") ON UPDATE NO ACTION;

ALTER TABLE "Label" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Label"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "TransactionTag" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "TransactionTag"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
