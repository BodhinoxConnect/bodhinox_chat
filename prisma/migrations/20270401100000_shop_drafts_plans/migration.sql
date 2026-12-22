-- Store builder: named drafts, preview links and planned publishing. New tables only, additive.
-- shop_theme_drafts: a parked copy of the whole design (the same shape and size limit as shop_storefronts.draft, which stays
--   the one working draft).
-- shop_preview_links: an expiring link that shows a draft to someone without an account. The link itself is sealed with a key and
--   never stored; removing the row ends it.
-- shop_publish_plans: a design that goes live at a set time, and what to go back to. The worker carries it out.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_theme_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND octet_length(document::text) <= 131072),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE INDEX shop_theme_drafts_list_idx ON shop_theme_drafts (account_id, updated_at DESC);
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_theme_drafts FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
ALTER TABLE shop_theme_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_theme_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_theme_drafts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON shop_theme_drafts FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
REVOKE ALL ON shop_theme_drafts FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON shop_theme_drafts TO bodhinox_app;
GRANT SELECT ON shop_theme_drafts TO bodhinox_worker;
GRANT UPDATE (name, document, updated_at) ON shop_theme_drafts TO bodhinox_app;

CREATE TABLE shop_preview_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  -- NULL: the working draft.
  draft_id uuid,
  label text CHECK (label IS NULL OR char_length(btrim(label)) BETWEEN 1 AND 60),
  expires_at timestamptz NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, draft_id) REFERENCES shop_theme_drafts(account_id, id) ON DELETE CASCADE,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '31 days')
);
CREATE INDEX shop_preview_links_list_idx ON shop_preview_links (account_id, created_at DESC);
CREATE INDEX shop_preview_links_draft_idx ON shop_preview_links (account_id, draft_id) WHERE draft_id IS NOT NULL;
ALTER TABLE shop_preview_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_preview_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_preview_links FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON shop_preview_links FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
REVOKE ALL ON shop_preview_links FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON shop_preview_links TO bodhinox_app;
GRANT SELECT ON shop_preview_links TO bodhinox_worker;

CREATE TABLE shop_publish_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND octet_length(document::text) <= 131072),
  publish_at timestamptz NOT NULL,
  revert_at timestamptz,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','live','done','cancelled','failed')),
  -- The number in shop_theme_versions this plan put live, and the one that was live before.
  version_number integer CHECK (version_number > 0),
  -- What was live before (template, theme, document), kept only until the plan has ended.
  before jsonb CHECK (before IS NULL OR (jsonb_typeof(before) = 'object' AND octet_length(before::text) <= 196608)),
  problem text CHECK (problem IS NULL OR problem ~ '^[a-z_]{1,40}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CHECK (revert_at IS NULL OR revert_at > publish_at)
);
CREATE INDEX shop_publish_plans_list_idx ON shop_publish_plans (account_id, publish_at DESC);
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_publish_plans FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
ALTER TABLE shop_publish_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_publish_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_publish_plans FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON shop_publish_plans FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
REVOKE ALL ON shop_publish_plans FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON shop_publish_plans TO bodhinox_app;
CREATE POLICY worker_write ON shop_publish_plans FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON shop_publish_plans TO bodhinox_worker;
GRANT UPDATE (status, version_number, before, problem, updated_at) ON shop_publish_plans TO bodhinox_worker;
GRANT UPDATE (status, version_number, before, problem, updated_at) ON shop_publish_plans TO bodhinox_app;

COMMIT;
