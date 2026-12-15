-- The columns that hold one of a few words, checked by the database as
-- ApiToken.access already is (A1-18). A role nobody spelled right was
-- silently "not an owner"; an account type nobody spelled right crashed the
-- reports. NOT VALID: enforced for every row written from now on, without
-- scanning — or failing on — what is already there.

ALTER TABLE "Membership" ADD CONSTRAINT "Membership_role_check"
  CHECK ("role" IN ('OWNER', 'MEMBER', 'VIEWER')) NOT VALID;

ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check"
  CHECK ("role" IN ('OWNER', 'MEMBER', 'VIEWER')) NOT VALID;

ALTER TABLE "Account" ADD CONSTRAINT "Account_type_check"
  CHECK ("type" IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')) NOT VALID;

ALTER TABLE "Account" ADD CONSTRAINT "Account_normalBalance_check"
  CHECK ("normalBalance" IN ('DEBIT', 'CREDIT')) NOT VALID;

ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_source_check"
  CHECK ("source" IN ('MANUAL', 'BREX_CARD', 'BREX_CASH', 'MEOW_CHECKING', 'WISE_BALANCE', 'CSV')) NOT VALID;

ALTER TABLE "CategoryRule" ADD CONSTRAINT "CategoryRule_direction_check"
  CHECK ("direction" IN ('IN', 'OUT')) NOT VALID;
