-- left-b: one run of "Send existing contacts" to a connected CRM (CRM_BACKFILL_ENABLED, off by default).
--
-- Counts and ids only: how far the walk through the contacts is (cursor_contact_id), how many were queued, and why it stopped.
-- One running run per connection. An admin starts and stops a run through the app role; the worker walks and counts.
-- A new, empty table, so plain checks and indexes are fine. The foreign key to crm_connections is in 20270311200100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270311200000_crm_backfill_runs.
-- Rollback: unset CRM_BACKFILL_ENABLED; the table can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE crm_backfill_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'stopped')),
  cap integer NOT NULL CHECK (cap BETWEEN 1 AND 100000),
  walked integer NOT NULL DEFAULT 0 CHECK (walked >= 0),
  queued integer NOT NULL DEFAULT 0 CHECK (queued >= 0),
  cursor_contact_id uuid,
  stop_code text CHECK (stop_code ~ '^[a-z_]{1,40}$'),
  started_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX crm_backfill_runs_one_running ON crm_backfill_runs (connection_id) WHERE status = 'running';
CREATE INDEX crm_backfill_runs_connection_idx ON crm_backfill_runs (account_id, connection_id, created_at DESC);

ALTER TABLE crm_backfill_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_backfill_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON crm_backfill_runs FROM PUBLIC;
CREATE POLICY admin_read ON crm_backfill_runs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON crm_backfill_runs FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON crm_backfill_runs FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON crm_backfill_runs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON crm_backfill_runs TO bodhinox_app;
GRANT INSERT (connection_id, cap, started_by) ON crm_backfill_runs TO bodhinox_app;
GRANT UPDATE (status, stop_code, finished_at) ON crm_backfill_runs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_backfill_runs TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON crm_backfill_runs FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
