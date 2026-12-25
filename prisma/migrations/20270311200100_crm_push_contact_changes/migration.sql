-- left-b: "Send later changes" per CRM connection. Off unless an admin turns it on, which only works while CRM_BACKFILL_ENABLED is on.
--
-- The app role reads crm_connections by column, so the SELECT grant matters: the contacts trigger of 20270311200400 runs with the
-- caller's own rights and would otherwise queue nothing for a change made in the app.
-- The runs of 20270311200000 go with their connection. That key is validated in 20270311200500.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270311200100_crm_push_contact_changes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_connections ADD COLUMN push_contact_changes boolean NOT NULL DEFAULT false;
GRANT SELECT (push_contact_changes), UPDATE (push_contact_changes) ON crm_connections TO bodhinox_app;
ALTER TABLE crm_backfill_runs ADD CONSTRAINT crm_backfill_runs_connection_fkey FOREIGN KEY (account_id, connection_id)
  REFERENCES crm_connections(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
