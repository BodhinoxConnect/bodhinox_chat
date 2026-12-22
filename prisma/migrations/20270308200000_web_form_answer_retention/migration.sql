BEGIN;
SET LOCAL lock_timeout = '5s';

-- fix-b: how many days a workspace keeps finished web form answers that are not linked to a contact; the nightly
-- retention sweep (src/lib/jobs/data-retention.ts) deletes older ones. The constant default makes this a
-- metadata-only change. No grant or policy change: accounts is already readable and updatable under tenant_update
-- (admins only). Validated in the next migration.
ALTER TABLE accounts ADD COLUMN web_form_answer_retention_days integer NOT NULL DEFAULT 180;
ALTER TABLE accounts ADD CONSTRAINT accounts_web_form_answer_retention_check
  CHECK (web_form_answer_retention_days BETWEEN 30 AND 730) NOT VALID;
COMMIT;
