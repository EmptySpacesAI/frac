-- What a company is, and each account's tax category.
--
-- entityType and industry are null on every existing company, which keeps the
-- chart and the categoriser it had (lib/workspaces.ts → chartFor(null)).
-- taxLine is filled for the default chart's income and expense accounts, by
-- code, where the account still has the type the default has
-- (lib/taxForms.ts → DEFAULT_TAX_CATEGORY, the same table). Adding a nullable
-- column rewrites nothing; the UPDATE touches a few rows per company.
SET lock_timeout = '5s';

ALTER TABLE "WorkspaceSettings" ADD COLUMN "entityType" TEXT;
ALTER TABLE "WorkspaceSettings" ADD COLUMN "industry" TEXT;
ALTER TABLE "WorkspaceSettings" ADD CONSTRAINT "WorkspaceSettings_entityType_check"
  CHECK ("entityType" IN ('SOLE_PROP', 'LLC_SINGLE', 'LLC_MULTI', 'PARTNERSHIP', 'S_CORP', 'C_CORP', 'NONPROFIT'));

ALTER TABLE "Account" ADD COLUMN "taxLine" TEXT;

UPDATE "Account" AS a SET "taxLine" = d.category
FROM (VALUES
  ('4000', 'INCOME', 'sales'),
  ('4100', 'INCOME', 'other_income'),
  ('4900', 'INCOME', 'other_income'),
  ('4950', 'INCOME', 'other_income'),
  ('5000', 'EXPENSE', 'other'),
  ('5100', 'EXPENSE', 'other'),
  ('5200', 'EXPENSE', 'wages'),
  ('5210', 'EXPENSE', 'owner_pay'),
  ('5250', 'EXPENSE', 'insurance'),
  ('5300', 'EXPENSE', 'contract_labor'),
  ('5400', 'EXPENSE', 'office'),
  ('5500', 'EXPENSE', 'travel'),
  ('5600', 'EXPENSE', 'meals'),
  ('5700', 'EXPENSE', 'advertising'),
  ('5750', 'EXPENSE', 'other'),
  ('5800', 'EXPENSE', 'legal_professional'),
  ('5850', 'EXPENSE', 'taxes_licenses'),
  ('5900', 'EXPENSE', 'other')
) AS d(code, type, category)
WHERE a."code" = d.code AND a."type" = d.type AND a."taxLine" IS NULL;
