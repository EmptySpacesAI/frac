-- Bills the company owes: lib/bills.ts, docs/bills.md. Beside the books, like
-- invoices: nothing here references a journal entry or writes one. All four
-- tables are ledger tables under row-level security.

SET lock_timeout = '5s';

CREATE TABLE "Bill" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "vendorName" TEXT NOT NULL,
    "number" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
    "date" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "voidedOn" TIMESTAMP(3),
    "notes" TEXT,
    "totalCents" BIGINT NOT NULL,
    "clientReference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bill_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BillLine" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "billId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "description" TEXT,
    "amountCents" BIGINT NOT NULL,
    "accountId" TEXT NOT NULL,

    CONSTRAINT "BillLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BillPayment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "billId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillPayment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BillFile" (
    "billId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "filename" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "uploadedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillFile_pkey" PRIMARY KEY ("billId")
);
CREATE INDEX "Bill_workspaceId_date_idx" ON "Bill"("workspaceId", "date");
CREATE UNIQUE INDEX "Bill_workspaceId_id_key" ON "Bill"("workspaceId", "id");
CREATE UNIQUE INDEX "Bill_workspaceId_clientReference_key" ON "Bill"("workspaceId", "clientReference");
CREATE INDEX "BillLine_workspaceId_billId_idx" ON "BillLine"("workspaceId", "billId");
CREATE INDEX "BillLine_workspaceId_accountId_idx" ON "BillLine"("workspaceId", "accountId");
CREATE UNIQUE INDEX "BillLine_workspaceId_id_key" ON "BillLine"("workspaceId", "id");
CREATE INDEX "BillPayment_workspaceId_transactionId_idx" ON "BillPayment"("workspaceId", "transactionId");
CREATE UNIQUE INDEX "BillPayment_workspaceId_billId_transactionId_key" ON "BillPayment"("workspaceId", "billId", "transactionId");
CREATE UNIQUE INDEX "BillFile_workspaceId_billId_key" ON "BillFile"("workspaceId", "billId");
ALTER TABLE "Bill" ADD CONSTRAINT "Bill_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_workspaceId_billId_fkey" FOREIGN KEY ("workspaceId", "billId") REFERENCES "Bill"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "BillPayment" ADD CONSTRAINT "BillPayment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillPayment" ADD CONSTRAINT "BillPayment_workspaceId_billId_fkey" FOREIGN KEY ("workspaceId", "billId") REFERENCES "Bill"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillPayment" ADD CONSTRAINT "BillPayment_workspaceId_transactionId_fkey" FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillFile" ADD CONSTRAINT "BillFile_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BillFile" ADD CONSTRAINT "BillFile_workspaceId_billId_fkey" FOREIGN KEY ("workspaceId", "billId") REFERENCES "Bill"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Bill" ADD CONSTRAINT "Bill_status_check" CHECK ("status" IN ('ISSUED', 'VOID'));
ALTER TABLE "Bill" ADD CONSTRAINT "Bill_total_check" CHECK ("totalCents" > 0);
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_amount_check" CHECK ("amountCents" > 0);
ALTER TABLE "BillPayment" ADD CONSTRAINT "BillPayment_amount_check" CHECK ("amountCents" > 0);

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "Bill" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Bill"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "BillLine" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "BillLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "BillPayment" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "BillPayment"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "BillFile" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "BillFile"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
