-- v3.2-a: the custom role of a member. With one, account_memberships.role holds the standing role (agent or viewer), so
-- jobs, SQL and older code see less, never more. The app role gets no write on the new column (its UPDATE grants are per
-- column). NO ACTION: a role in use cannot be deleted, deleting the whole workspace can. Validated in the next migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE account_memberships ADD COLUMN custom_role_id uuid;
ALTER TABLE account_memberships ADD CONSTRAINT account_memberships_custom_role_fkey
  FOREIGN KEY (account_id, custom_role_id) REFERENCES account_roles (account_id, id) ON DELETE NO ACTION NOT VALID;
ALTER TABLE account_memberships ADD CONSTRAINT account_memberships_custom_role_check
  CHECK (custom_role_id IS NULL OR role IN ('agent','viewer')) NOT VALID;

COMMIT;
