-- Who a 1099-NEC is from and to (lib/form1099.ts): the company's own details,
-- one row, and each contractor's. A ledger table: row-level security like every
-- other. The taxpayer number is only ever stored sealed (lib/crypto.ts), which
-- the database holds to as well: no plaintext gets in, whoever writes it.
SET lock_timeout = '5s';

CREATE TABLE "TaxParty" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "kind" TEXT NOT NULL,
    "payeeKeys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "needs1099" BOOLEAN NOT NULL DEFAULT true,
    "nameType" TEXT NOT NULL,
    "businessName" TEXT NOT NULL DEFAULT '',
    "firstName" TEXT NOT NULL DEFAULT '',
    "middleName" TEXT NOT NULL DEFAULT '',
    "lastName" TEXT NOT NULL DEFAULT '',
    "tinType" TEXT,
    "tinSealed" TEXT,
    "tinLast4" TEXT,
    "address1" TEXT NOT NULL DEFAULT '',
    "address2" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL DEFAULT '',
    "state" TEXT NOT NULL DEFAULT '',
    "zip" TEXT NOT NULL DEFAULT '',
    "phone" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaxParty_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TaxParty_kind_check" CHECK ("kind" IN ('PAYER', 'RECIPIENT')),
    CONSTRAINT "TaxParty_nameType_check" CHECK ("nameType" IN ('B', 'I')),
    CONSTRAINT "TaxParty_tinType_check" CHECK ("tinType" IN ('SSN', 'EIN', 'ITIN', 'ATIN')),
    CONSTRAINT "TaxParty_tin_whole_check" CHECK (("tinSealed" IS NULL) = ("tinLast4" IS NULL) AND ("tinSealed" IS NULL) = ("tinType" IS NULL)),
    CONSTRAINT "TaxParty_tin_sealed_check" CHECK ("tinSealed" LIKE 'enc:v2:%'),
    CONSTRAINT "TaxParty_tinLast4_check" CHECK ("tinLast4" ~ '^[0-9]{4}$')
);

CREATE INDEX "TaxParty_workspaceId_idx" ON "TaxParty"("workspaceId");
-- One payer per company: itself.
CREATE UNIQUE INDEX "TaxParty_payer_key" ON "TaxParty"("workspaceId") WHERE "kind" = 'PAYER';

ALTER TABLE "TaxParty" ADD CONSTRAINT "TaxParty_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TaxParty" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "TaxParty"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
