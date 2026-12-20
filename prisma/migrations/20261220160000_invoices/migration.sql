-- Customers and invoices: lib/invoices.ts, docs/invoices.md. Beside the books,
-- never in them: nothing here references a journal entry or writes one.
--
-- Ledger tables under row-level security, but for InvoiceLink: a public link's
-- token is looked up before any company is known (lib/invoiceLinks.ts).

SET lock_timeout = '5s';

CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "name" TEXT NOT NULL,
    "email" TEXT,
    "address" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoiceSettings" (
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "prefix" TEXT NOT NULL DEFAULT 'INV-',
    "nextNumber" INTEGER NOT NULL DEFAULT 1,
    "termsDays" INTEGER NOT NULL DEFAULT 30,
    "fromDetails" TEXT,
    "notes" TEXT,
    "paymentUrl" TEXT,
    "taxName" TEXT,
    "taxRateMilli" INTEGER NOT NULL DEFAULT 0,
    "emailDay" TIMESTAMP(3),
    "emailCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "InvoiceSettings_pkey" PRIMARY KEY ("workspaceId")
);

CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "customerId" TEXT NOT NULL,
    "number" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "date" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "voidedOn" TIMESTAMP(3),
    "notes" TEXT,
    "paymentUrl" TEXT,
    "billToName" TEXT,
    "billToAddress" TEXT,
    "fromDetails" TEXT,
    "taxName" TEXT,
    "taxRateMilli" INTEGER NOT NULL DEFAULT 0,
    "taxAccountId" TEXT,
    "subtotalCents" BIGINT NOT NULL,
    "taxCents" BIGINT NOT NULL DEFAULT 0,
    "totalCents" BIGINT NOT NULL,
    "clientReference" TEXT,
    "emailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoiceLine" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "invoiceId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "quantityMilli" INTEGER NOT NULL,
    "unitPriceCents" BIGINT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "accountId" TEXT NOT NULL,
    "taxable" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "InvoiceLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoicePayment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "invoiceId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "feeCents" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoicePayment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoiceLink" (
    "token" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceLink_pkey" PRIMARY KEY ("token")
);
CREATE UNIQUE INDEX "Customer_workspaceId_id_key" ON "Customer"("workspaceId", "id");
CREATE INDEX "Invoice_workspaceId_customerId_idx" ON "Invoice"("workspaceId", "customerId");
CREATE INDEX "Invoice_workspaceId_date_idx" ON "Invoice"("workspaceId", "date");
CREATE UNIQUE INDEX "Invoice_workspaceId_id_key" ON "Invoice"("workspaceId", "id");
CREATE UNIQUE INDEX "Invoice_workspaceId_number_key" ON "Invoice"("workspaceId", "number");
CREATE UNIQUE INDEX "Invoice_workspaceId_clientReference_key" ON "Invoice"("workspaceId", "clientReference");
CREATE INDEX "InvoiceLine_workspaceId_invoiceId_idx" ON "InvoiceLine"("workspaceId", "invoiceId");
CREATE INDEX "InvoiceLine_workspaceId_accountId_idx" ON "InvoiceLine"("workspaceId", "accountId");
CREATE UNIQUE INDEX "InvoiceLine_workspaceId_id_key" ON "InvoiceLine"("workspaceId", "id");
CREATE INDEX "InvoicePayment_workspaceId_transactionId_idx" ON "InvoicePayment"("workspaceId", "transactionId");
CREATE UNIQUE INDEX "InvoicePayment_workspaceId_invoiceId_transactionId_key" ON "InvoicePayment"("workspaceId", "invoiceId", "transactionId");
CREATE UNIQUE INDEX "InvoiceLink_workspaceId_invoiceId_key" ON "InvoiceLink"("workspaceId", "invoiceId");
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceSettings" ADD CONSTRAINT "InvoiceSettings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_workspaceId_customerId_fkey" FOREIGN KEY ("workspaceId", "customerId") REFERENCES "Customer"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_workspaceId_taxAccountId_fkey" FOREIGN KEY ("workspaceId", "taxAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_workspaceId_invoiceId_fkey" FOREIGN KEY ("workspaceId", "invoiceId") REFERENCES "Invoice"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_workspaceId_accountId_fkey" FOREIGN KEY ("workspaceId", "accountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_workspaceId_invoiceId_fkey" FOREIGN KEY ("workspaceId", "invoiceId") REFERENCES "Invoice"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_workspaceId_transactionId_fkey" FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceLink" ADD CONSTRAINT "InvoiceLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceLink" ADD CONSTRAINT "InvoiceLink_workspaceId_invoiceId_fkey" FOREIGN KEY ("workspaceId", "invoiceId") REFERENCES "Invoice"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_status_check" CHECK ("status" IN ('DRAFT', 'ISSUED', 'VOID'));
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_total_check" CHECK ("subtotalCents" >= 0 AND "taxCents" >= 0 AND "totalCents" = "subtotalCents" + "taxCents");
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_amount_check" CHECK ("quantityMilli" > 0 AND "unitPriceCents" >= 0 AND "amountCents" >= 0);
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_amount_check" CHECK ("amountCents" > 0 AND "feeCents" >= 0);

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "Customer" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Customer"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "InvoiceSettings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "InvoiceSettings"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "Invoice" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Invoice"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "InvoiceLine" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "InvoiceLine"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "InvoicePayment" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "InvoicePayment"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
