-- Loans and their payments' interest (lib/loans.ts). Two new ledger tables, so
-- nothing already in the books changes.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "Loan" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "name" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "rateMilli" INTEGER NOT NULL,
    "termMonths" INTEGER NOT NULL,
    "startedOn" TIMESTAMP(3) NOT NULL,
    "firstPaymentOn" TIMESTAMP(3) NOT NULL,
    "paymentCents" BIGINT,
    "interestMethod" TEXT NOT NULL DEFAULT 'MONTHLY',
    "openingBalanceCents" BIGINT,
    "openingOn" TIMESTAMP(3),
    "autoSplit" BOOLEAN NOT NULL DEFAULT true,
    "liabilityAccountId" TEXT NOT NULL,
    "interestAccountId" TEXT NOT NULL,
    "pastInterestAccountIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Loan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoanPayment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT current_workspace_id(),
    "loanId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "interestCents" BIGINT NOT NULL,
    "decidedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoanPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Loan_workspaceId_interestAccountId_idx" ON "Loan"("workspaceId", "interestAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "Loan_workspaceId_id_key" ON "Loan"("workspaceId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Loan_workspaceId_liabilityAccountId_key" ON "Loan"("workspaceId", "liabilityAccountId");

-- CreateIndex
CREATE INDEX "LoanPayment_workspaceId_loanId_idx" ON "LoanPayment"("workspaceId", "loanId");

-- CreateIndex
CREATE UNIQUE INDEX "LoanPayment_workspaceId_transactionId_key" ON "LoanPayment"("workspaceId", "transactionId");

-- AddForeignKey
ALTER TABLE "Loan" ADD CONSTRAINT "Loan_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Loan" ADD CONSTRAINT "Loan_workspaceId_liabilityAccountId_fkey" FOREIGN KEY ("workspaceId", "liabilityAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Loan" ADD CONSTRAINT "Loan_workspaceId_interestAccountId_fkey" FOREIGN KEY ("workspaceId", "interestAccountId") REFERENCES "Account"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_workspaceId_loanId_fkey" FOREIGN KEY ("workspaceId", "loanId") REFERENCES "Loan"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_workspaceId_transactionId_fkey" FOREIGN KEY ("workspaceId", "transactionId") REFERENCES "Transaction"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Loan" ADD CONSTRAINT "Loan_terms_check" CHECK (
  "amountCents" > 0 AND "rateMilli" BETWEEN 0 AND 100000 AND "termMonths" BETWEEN 1 AND 600
  AND ("paymentCents" IS NULL OR "paymentCents" > 0)
  AND "firstPaymentOn" >= "startedOn"
  AND "interestMethod" IN ('MONTHLY', 'DAILY')
  AND "liabilityAccountId" <> "interestAccountId"
);
ALTER TABLE "Loan" ADD CONSTRAINT "Loan_opening_check" CHECK (
  ("openingOn" IS NULL) = ("openingBalanceCents" IS NULL) AND ("openingBalanceCents" IS NULL OR "openingBalanceCents" >= 0)
);
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_check" CHECK ("interestCents" >= 0 AND "decidedBy" IN ('TERMS', 'PERSON'));

-- Row-level security, as on every ledger table (ENABLE, never FORCE).
ALTER TABLE "Loan" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "Loan"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());

ALTER TABLE "LoanPayment" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workspace_isolation" ON "LoanPayment"
    USING ("workspaceId" = current_workspace_id())
    WITH CHECK ("workspaceId" = current_workspace_id());
