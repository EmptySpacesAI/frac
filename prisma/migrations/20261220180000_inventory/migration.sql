-- Goods bought to sell: the items, and what came in and went out of each
-- (docs/inventory.md). Invoice and bill lines can name one.

SET lock_timeout = '5s';

ALTER TABLE "InvoiceLine" ADD COLUMN     "itemId" TEXT;
ALTER TABLE "BillLine" ADD COLUMN     "itemId" TEXT,
ADD COLUMN     "quantityMilli" INTEGER;

CREATE TABLE "Item" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "name" TEXT NOT NULL,
    "sku" TEXT,
    "unitPriceCents" BIGINT NOT NULL DEFAULT 0,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "inventoryAccountId" TEXT NOT NULL,
    "cogsAccountId" TEXT NOT NULL,
    "clientReference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Item_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "StockMovement" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "itemId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "quantityMilli" BIGINT NOT NULL,
    "costCents" BIGINT NOT NULL,
    "note" TEXT,
    "journalEntryId" TEXT,
    "invoiceId" TEXT,
    "billId" TEXT,
    "reversesId" TEXT,
    "clientReference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockMovement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Item_workspaceId_inventoryAccountId_idx" ON "Item"("workspaceId", "inventoryAccountId");
CREATE INDEX "Item_workspaceId_cogsAccountId_idx" ON "Item"("workspaceId", "cogsAccountId");
CREATE UNIQUE INDEX "Item_workspaceId_id_key" ON "Item"("workspaceId", "id");
CREATE UNIQUE INDEX "Item_workspaceId_sku_key" ON "Item"("workspaceId", "sku");
CREATE UNIQUE INDEX "Item_workspaceId_clientReference_key" ON "Item"("workspaceId", "clientReference");
CREATE INDEX "StockMovement_workspaceId_itemId_date_idx" ON "StockMovement"("workspaceId", "itemId", "date");
CREATE INDEX "StockMovement_workspaceId_invoiceId_idx" ON "StockMovement"("workspaceId", "invoiceId");
CREATE INDEX "StockMovement_workspaceId_billId_idx" ON "StockMovement"("workspaceId", "billId");
CREATE UNIQUE INDEX "StockMovement_workspaceId_id_key" ON "StockMovement"("workspaceId", "id");
CREATE UNIQUE INDEX "StockMovement_workspaceId_journalEntryId_key" ON "StockMovement"("workspaceId", "journalEntryId");
CREATE UNIQUE INDEX "StockMovement_workspaceId_reversesId_key" ON "StockMovement"("workspaceId", "reversesId");
CREATE UNIQUE INDEX "StockMovement_workspaceId_clientReference_key" ON "StockMovement"("workspaceId", "clientReference");
CREATE INDEX "InvoiceLine_workspaceId_itemId_idx" ON "InvoiceLine"("workspaceId", "itemId");
CREATE INDEX "BillLine_workspaceId_itemId_idx" ON "BillLine"("workspaceId", "itemId");
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_workspaceId_itemId_fkey" FOREIGN KEY ("workspaceId", "itemId") REFERENCES "Item"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_workspaceId_itemId_fkey" FOREIGN KEY ("workspaceId", "itemId") REFERENCES "Item"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "Item" ADD CONSTRAINT "Item_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Item" ADD CONSTRAINT "Item_workspaceId_inventoryAccountId_fkey" FOREIGN KEY ("workspaceId", "inventoryAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Item" ADD CONSTRAINT "Item_workspaceId_cogsAccountId_fkey" FOREIGN KEY ("workspaceId", "cogsAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_itemId_fkey" FOREIGN KEY ("workspaceId", "itemId") REFERENCES "Item"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_journalEntryId_fkey" FOREIGN KEY ("workspaceId", "journalEntryId") REFERENCES "JournalEntry"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_invoiceId_fkey" FOREIGN KEY ("workspaceId", "invoiceId") REFERENCES "Invoice"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_billId_fkey" FOREIGN KEY ("workspaceId", "billId") REFERENCES "Bill"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_workspaceId_reversesId_fkey" FOREIGN KEY ("workspaceId", "reversesId") REFERENCES "StockMovement"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "Item" ADD CONSTRAINT "Item_price_check" CHECK ("unitPriceCents" >= 0);
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_kind_check" CHECK ("kind" IN ('PURCHASE', 'SALE', 'COUNT'));
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_quantity_check" CHECK ("quantityMilli" <> 0);
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_cost_check" CHECK ("costCents" = 0 OR ("costCents" > 0) = ("quantityMilli" > 0));
ALTER TABLE "BillLine" ADD CONSTRAINT "BillLine_item_check" CHECK (("itemId" IS NULL) = ("quantityMilli" IS NULL) AND ("quantityMilli" IS NULL OR "quantityMilli" > 0));

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "Item" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Item"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
ALTER TABLE "StockMovement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "StockMovement"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
