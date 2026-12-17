-- igp-d: Instagram comment moderation by hand (behind INSTAGRAM_COMMENT_MODERATION_ENABLED).
--
-- instagram_comment_actions: one row per click of an admin (reply, hide, unhide or delete a comment, turn the
-- comments of a post off or on), written in the same transaction as its job, instagram.comment_action.
--   - No customer comment text is stored: comments are always read live from Meta. reply_text is the workspace's
--     own text. Settled rows are swept after 90 days (src/lib/jobs/data-retention.ts).
--   - An action runs once (dispatchOnce, one outbound intent per row): status only moves queued -> done | failed |
--     unknown. unknown is an unclear answer from Meta, shown as "Check on Instagram" and never repeated.
--   - One queued action per comment (or per post, for the two post actions) at a time.
-- Members read; admins insert queued rows as themselves; only the worker settles them. requested_by is audit
-- identity (SET NULL when the user is removed). Additive: a new, empty table, so plain indexes are fine.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_comment_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instagram_account_id uuid NOT NULL,
  media_id text NOT NULL CHECK (media_id ~ '^\d{1,32}$'),
  comment_id text CHECK (comment_id ~ '^\d{1,32}$'),
  action text NOT NULL CHECK (action IN ('reply','hide','unhide','delete','comments_off','comments_on')),
  reply_text text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','done','failed','unknown')),
  result_id text CHECK (result_id ~ '^\d{1,32}$'),
  error_code text CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
  requested_by uuid REFERENCES auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((comment_id IS NULL) = (action IN ('comments_off','comments_on'))),
  CHECK ((action = 'reply') = (reply_text IS NOT NULL)),
  CHECK (reply_text IS NULL OR char_length(btrim(reply_text)) BETWEEN 1 AND 2200),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id)
);
-- The Moderate page reads a post's newest actions.
CREATE INDEX instagram_comment_actions_media_idx ON instagram_comment_actions (account_id, instagram_account_id, media_id, created_at DESC);
-- One queued action per comment or post at a time.
CREATE UNIQUE INDEX instagram_comment_actions_one_queued_idx ON instagram_comment_actions
  (account_id, instagram_account_id, COALESCE(comment_id, media_id)) WHERE status = 'queued';
-- The retention sweep.
CREATE INDEX instagram_comment_actions_created_idx ON instagram_comment_actions (created_at);

ALTER TABLE instagram_comment_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_comment_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_comment_actions FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_request ON instagram_comment_actions FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'queued'
    AND requested_by = app_user_id() AND result_id IS NULL AND error_code IS NULL);
CREATE POLICY worker_write ON instagram_comment_actions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON instagram_comment_actions TO bodhinox_app;
GRANT INSERT (account_id, instagram_account_id, media_id, comment_id, action, reply_text, requested_by)
  ON instagram_comment_actions TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON instagram_comment_actions TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON instagram_comment_actions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- For every role, the worker included: a settled action never changes status, and what was asked never changes.
CREATE FUNCTION instagram_comment_actions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.status <> OLD.status AND OLD.status <> 'queued' THEN
    RAISE EXCEPTION 'instagram_comment_action_status_transition' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.account_id, NEW.instagram_account_id, NEW.media_id, NEW.action)
       IS DISTINCT FROM (OLD.account_id, OLD.instagram_account_id, OLD.media_id, OLD.action)
     OR NEW.comment_id IS DISTINCT FROM OLD.comment_id OR NEW.reply_text IS DISTINCT FROM OLD.reply_text THEN
    RAISE EXCEPTION 'instagram_comment_action_fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION instagram_comment_actions_guard() FROM PUBLIC;
CREATE TRIGGER instagram_comment_actions_guard BEFORE UPDATE ON instagram_comment_actions
  FOR EACH ROW EXECUTE FUNCTION instagram_comment_actions_guard();

COMMIT;
