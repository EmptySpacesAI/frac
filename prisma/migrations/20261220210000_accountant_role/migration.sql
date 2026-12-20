-- A fourth role: an accountant keeps the books and closes them, and manages
-- neither the team nor the banks (lib/roles.ts). The two checks are replaced
-- by wider ones. Each is added NOT VALID and then validated, as
-- 20261027123000 does: a row an old database kept in spite of the check leaves
-- it NOT VALID with a warning, rather than failing the deploy.
-- The release before this one knows no such role and serves beside this one for
-- a few minutes: it asks only for OWNER and VIEWER, so it takes an accountant
-- for a member, who keeps the books and is refused everything an owner does,
-- closing them included.
SET lock_timeout = '5s';

ALTER TABLE "Membership" DROP CONSTRAINT "Membership_role_check";
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_role_check"
  CHECK ("role" IN ('OWNER', 'ACCOUNTANT', 'MEMBER', 'VIEWER')) NOT VALID;

ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_role_check";
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check"
  CHECK ("role" IN ('OWNER', 'ACCOUNTANT', 'MEMBER', 'VIEWER')) NOT VALID;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Membership', 'Invitation'] LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', t, t || '_role_check');
    EXCEPTION
      WHEN check_violation OR lock_not_available THEN
        RAISE WARNING '% not validated: %', t || '_role_check', SQLERRM;
    END;
  END LOOP;
END $$;
