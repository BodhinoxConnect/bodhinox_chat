-- v1.4-l: the versions of an A/B campaign (CAMPAIGN_AB_TEST_ENABLED).
--
-- broadcast_variants: one row per message version of a campaign, position 0 = A, 1 = B (2 and 3 are free for later).
--   template_variables has the shape of broadcasts.template_variables, send extras key included; header_media_url is
--   the version's own header link. A campaign without a test has no rows here and is sent as before.
-- Members read; only the worker writes. New, empty table. Its key to broadcasts and the recipients' column come in
-- the files after this one.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  broadcast_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 3),
  template_name text NOT NULL,
  template_language text NOT NULL DEFAULT 'en_US',
  template_variables jsonb NOT NULL DEFAULT '{}',
  header_media_url text CHECK (header_media_url IS NULL OR char_length(header_media_url) <= 2048),
  click_tracked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, broadcast_id, position),
  UNIQUE (account_id, broadcast_id, id)
);

ALTER TABLE broadcast_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_variants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON broadcast_variants FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON broadcast_variants FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON broadcast_variants TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON broadcast_variants TO bodhinox_worker;

COMMIT;
