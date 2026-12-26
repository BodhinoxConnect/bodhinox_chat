-- v3.0-d: the worker may append to the contact timeline, so an owner set by automatic assignment
-- (CONTACT_OWNER_AUTO_ENABLED, src/lib/contacts/owner-auto.ts) shows there as a hand-made one does.
--
-- Additive: INSERT only, in the worker's current workspace; it still cannot change or delete a row.
-- If the table is busy this fails with nothing applied: run
--   prisma migrate resolve --rolled-back 20270320200200_contact_activity_worker_insert
-- and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT INSERT ON contact_activity TO bodhinox_worker;
CREATE POLICY worker_insert ON contact_activity FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id()); -- additive-exception: the worker records the automatic owner (v3.0-d), brief catalog lock

COMMIT;
