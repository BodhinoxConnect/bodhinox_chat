-- v3.2-a: validates the constraints of 20270410100100 (no lock that blocks reads or writes).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE account_memberships VALIDATE CONSTRAINT account_memberships_custom_role_fkey;
ALTER TABLE account_memberships VALIDATE CONSTRAINT account_memberships_custom_role_check;

COMMIT;
