-- AI pictures a member makes (POST /api/ai/images). The file is in the media library; a row keeps what the member asked
-- for. media_id is NULL while the picture is being made, and a member has at most one such row per workspace, so a
-- repeated request never pays twice. Written only while AI_MEMBER_IMAGES_ENABLED is on. Additive.
-- The keys to media_objects and account_memberships come in the next two files: one locked table per transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  media_id uuid,
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 1000),
  size text NOT NULL CHECK (size IN ('square','portrait','wide')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE INDEX ai_images_member_idx ON ai_images (account_id, user_id, created_at DESC, id DESC);
CREATE INDEX ai_images_media_idx ON ai_images (account_id, media_id);
CREATE UNIQUE INDEX ai_images_making_key ON ai_images (account_id, user_id) WHERE media_id IS NULL;

ALTER TABLE ai_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_images FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_images FROM PUBLIC;
-- A member sees and makes their own pictures only. A finished picture is not changed; it goes with its file.
CREATE POLICY own_read ON ai_images FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY own_insert ON ai_images FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('agent') AND media_id IS NULL);
CREATE POLICY own_finish ON ai_images FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('agent') AND media_id IS NULL)
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY own_give_up ON ai_images FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('agent') AND media_id IS NULL);
GRANT SELECT, DELETE ON ai_images TO bodhinox_app;
GRANT INSERT (account_id, user_id, prompt, size), UPDATE (media_id, created_at) ON ai_images TO bodhinox_app;

COMMIT;
