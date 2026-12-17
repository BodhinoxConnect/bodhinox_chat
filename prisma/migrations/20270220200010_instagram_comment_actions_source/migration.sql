-- igp-e: who asked for a comment action. source 'manual' is an admin's click (igp-d); 'auto' is a comment hidden by the
-- account's rules, with the reason. An automatic action can only be 'hide', and nobody requested it.
--
-- The app role's INSERT grant lists its columns and does not change, so a browser request always makes a 'manual' row;
-- its SELECT grant is on the table and covers the new columns. The checks are validated in 20270220200100. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_actions
  ADD COLUMN source text NOT NULL DEFAULT 'manual',
  ADD COLUMN reason text;
ALTER TABLE instagram_comment_actions ADD CONSTRAINT instagram_comment_actions_source_check
  CHECK (source IN ('manual','auto')) NOT VALID;
ALTER TABLE instagram_comment_actions ADD CONSTRAINT instagram_comment_actions_reason_check
  CHECK (reason IS NULL OR reason IN ('link','word','ai_spam')) NOT VALID;
ALTER TABLE instagram_comment_actions ADD CONSTRAINT instagram_comment_actions_auto_check
  CHECK ((source = 'auto') = (reason IS NOT NULL) AND (source = 'manual' OR (action = 'hide' AND requested_by IS NULL))) NOT VALID;

-- As in 20270215600000, plus: where an action came from never changes either.
CREATE OR REPLACE FUNCTION instagram_comment_actions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.status <> OLD.status AND OLD.status <> 'queued' THEN
    RAISE EXCEPTION 'instagram_comment_action_status_transition' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.account_id, NEW.instagram_account_id, NEW.media_id, NEW.action)
       IS DISTINCT FROM (OLD.account_id, OLD.instagram_account_id, OLD.media_id, OLD.action)
     OR NEW.comment_id IS DISTINCT FROM OLD.comment_id OR NEW.reply_text IS DISTINCT FROM OLD.reply_text
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'instagram_comment_action_fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION instagram_comment_actions_guard() FROM PUBLIC;

COMMIT;
