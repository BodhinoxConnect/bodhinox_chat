-- v3.0-e: business-hours first reply time.
-- analytics_reply_time_settings: one row per workspace that measures it, made when an admin or owner starts it. open_since is
-- the workspace-local day measuring started (earlier waits never get the measure); materialised_to is the worker's cursor.
-- first_reply_open_times: the open seconds of one answered wait (src/lib/analytics/first-reply.ts), written once by the worker
-- with the hours in force then and never recomputed. Ids, times and second counts only.
-- New tables only. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270320300000_reply_open_times.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE analytics_reply_time_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  default_measure text NOT NULL DEFAULT 'clock' CHECK (default_measure IN ('clock','open')),
  open_since date NOT NULL,
  materialised_to timestamptz NOT NULL,
  started_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE first_reply_open_times (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  wait_at timestamptz NOT NULL,
  reply_at timestamptz NOT NULL,
  open_secs integer NOT NULL CHECK (open_secs >= 0),
  measured_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, conversation_id, wait_at),
  CHECK (reply_at >= wait_at)
);
CREATE INDEX first_reply_open_times_wait_idx ON first_reply_open_times (account_id, wait_at);

ALTER TABLE analytics_reply_time_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_reply_time_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON analytics_reply_time_settings FROM PUBLIC;
CREATE POLICY tenant_read ON analytics_reply_time_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id=app_account_id());
CREATE POLICY app_insert ON analytics_reply_time_settings FOR INSERT TO bodhinox_app
  WITH CHECK (account_id=app_account_id() AND app_write_allowed('admin'));
CREATE POLICY app_update ON analytics_reply_time_settings FOR UPDATE TO bodhinox_app
  USING (account_id=app_account_id() AND app_write_allowed('admin')) WITH CHECK (account_id=app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_cursor ON analytics_reply_time_settings FOR UPDATE TO bodhinox_worker
  USING (account_id=app_account_id()) WITH CHECK (account_id=app_account_id());
GRANT SELECT, INSERT (account_id, default_measure, open_since, materialised_to, started_by, updated_by),
  UPDATE (default_measure, updated_by, updated_at) ON analytics_reply_time_settings TO bodhinox_app;
GRANT SELECT, UPDATE (materialised_to) ON analytics_reply_time_settings TO bodhinox_worker;

ALTER TABLE first_reply_open_times ENABLE ROW LEVEL SECURITY;
ALTER TABLE first_reply_open_times FORCE ROW LEVEL SECURITY;
REVOKE ALL ON first_reply_open_times FROM PUBLIC;
CREATE POLICY tenant_read ON first_reply_open_times FOR SELECT TO bodhinox_app USING (account_id=app_account_id());
CREATE POLICY worker_write ON first_reply_open_times FOR ALL TO bodhinox_worker
  USING (account_id=app_account_id()) WITH CHECK (account_id=app_account_id());
GRANT SELECT ON first_reply_open_times TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON first_reply_open_times TO bodhinox_worker;

-- Workspaces that measure. Fixed definer read for the worker's scheduler.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY reply_time_settings_owner ON analytics_reply_time_settings FOR SELECT TO %I USING (true)', current_user);
END $$;
CREATE FUNCTION crm_accounts_measuring_reply_open_times() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id FROM analytics_reply_time_settings s LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_accounts_measuring_reply_open_times() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_measuring_reply_open_times() TO bodhinox_worker;
COMMIT;
