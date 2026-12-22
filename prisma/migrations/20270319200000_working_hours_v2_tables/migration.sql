-- v3.0-c (switch WORKING_HOURS_V2_ENABLED, off by default): holidays, the own week of a number or a team, and shifts.
-- Read only by src/lib/inbox/hours.ts, written by admins through /api/inbox/hours. Empty while the switch is off.
-- No customer content. Additive: three new tables, no existing table is locked beyond the keys to accounts.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Whole local days in the workspace time zone; yearly = the same month and day every year.
CREATE TABLE workspace_holidays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  holiday_date date NOT NULL,
  yearly boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, holiday_date, yearly)
);

ALTER TABLE workspace_holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_holidays FORCE ROW LEVEL SECURITY;
REVOKE ALL ON workspace_holidays FROM PUBLIC;
CREATE POLICY tenant_read ON workspace_holidays FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON workspace_holidays FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_holidays TO bodhinox_app;
GRANT SELECT ON workspace_holidays TO bodhinox_worker;

-- scope_type is a superset: the app writes 'number' and 'team' only. scope_id has no foreign key on purpose (it names
-- rows of different tables); a row whose number or team is gone is never looked up.
CREATE TABLE working_hours_overrides (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scope_type text NOT NULL CHECK (scope_type IN ('number','team','instagram_account','web_widget')),
  scope_id uuid NOT NULL,
  week jsonb NOT NULL CHECK (jsonb_typeof(week) = 'object'),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, scope_type, scope_id)
);

ALTER TABLE working_hours_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE working_hours_overrides FORCE ROW LEVEL SECURITY;
REVOKE ALL ON working_hours_overrides FROM PUBLIC;
CREATE POLICY tenant_read ON working_hours_overrides FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON working_hours_overrides FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON working_hours_overrides TO bodhinox_app;
GRANT SELECT ON working_hours_overrides TO bodhinox_worker;

-- Minutes of the local day; end_minute <= start_minute ends the next day. A member without rows is always on shift.
CREATE TABLE agent_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  weekday text NOT NULL CHECK (weekday IN ('mon','tue','wed','thu','fri','sat','sun')),
  start_minute smallint NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute smallint NOT NULL CHECK (end_minute BETWEEN 1 AND 1440),
  CHECK (start_minute <> end_minute),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, user_id, weekday, start_minute)
);

ALTER TABLE agent_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_shifts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON agent_shifts FROM PUBLIC;
CREATE POLICY tenant_read ON agent_shifts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON agent_shifts FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_shifts TO bodhinox_app;
GRANT SELECT ON agent_shifts TO bodhinox_worker;

COMMIT;
