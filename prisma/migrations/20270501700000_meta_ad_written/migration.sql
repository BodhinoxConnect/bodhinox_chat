-- Backlog 61: the ad texts Khaga wrote, kept to open, use or delete later. One row per press of the button: `variants` is what the
-- AI answered (the texts only, no picture and no ad account, so a row never belongs to one Facebook login).
-- The row is there before the AI is asked, with `variants` empty: a request that is sent twice finds it and is not charged twice.
-- Members of the workspace may read, the code shows it to admins only; only the worker role writes. Nothing writes while
-- AD_WRITTEN_ADS_ENABLED is unset. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501700000_meta_ad_written.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE meta_ad_written (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  -- Made in the browser for one press of the button.
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('whatsapp','instagram_direct','lead_form','website','messenger')),
  shape text NOT NULL CHECK (shape IN ('square','portrait','tall')),
  about text NOT NULL DEFAULT '' CHECK (char_length(about) <= 300),
  people text NOT NULL DEFAULT '' CHECK (char_length(people) <= 200),
  link_url text NOT NULL DEFAULT '' CHECK (char_length(link_url) <= 2048),
  -- The shop product it was written for; may be gone since.
  product_id uuid,
  variants jsonb CHECK (jsonb_typeof(variants) = 'array' AND jsonb_array_length(variants) BETWEEN 1 AND 3 AND char_length(variants::text) <= 32000),
  -- Historical audit identity of the admin who asked.
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, request_id)
);
CREATE INDEX meta_ad_written_newest ON meta_ad_written(account_id, created_at DESC);

ALTER TABLE meta_ad_written ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_ad_written FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON meta_ad_written FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON meta_ad_written FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON meta_ad_written TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON meta_ad_written TO bodhinox_worker;

COMMIT;
