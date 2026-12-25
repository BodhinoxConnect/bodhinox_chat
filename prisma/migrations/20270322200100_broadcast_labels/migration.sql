-- v3.1-c: short labels on campaigns. A label is a name on a campaign; there is no catalogue, so a label is gone when no
-- campaign carries it. One spelling per workspace is kept by lib/broadcasts/organise. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_labels (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  broadcast_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, broadcast_id, name)
);
CREATE UNIQUE INDEX broadcast_labels_campaign_name_key ON broadcast_labels (account_id, broadcast_id, lower(name));
CREATE INDEX broadcast_labels_name_idx ON broadcast_labels (account_id, lower(name));

ALTER TABLE broadcast_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_labels FORCE ROW LEVEL SECURITY;
REVOKE ALL ON broadcast_labels FROM PUBLIC;
CREATE POLICY tenant_read ON broadcast_labels FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON broadcast_labels FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT, DELETE ON broadcast_labels TO bodhinox_app;
GRANT SELECT ON broadcast_labels TO bodhinox_worker;

COMMIT;
