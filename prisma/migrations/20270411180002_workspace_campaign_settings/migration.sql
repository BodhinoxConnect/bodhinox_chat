-- S11: the workspace's campaign choices. pause_on_category_change: pause the campaigns that use a template when Meta has
-- moved it to another category. Admins write it, members and the worker read it; no row means off.
-- Additive: one new empty table. Read only while CAMPAIGN_CATEGORY_PAUSE_ENABLED is on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411180002_workspace_campaign_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE workspace_campaign_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  pause_on_category_change boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE workspace_campaign_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_campaign_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON workspace_campaign_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON workspace_campaign_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON workspace_campaign_settings TO bodhinox_app;
GRANT SELECT ON workspace_campaign_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON workspace_campaign_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
