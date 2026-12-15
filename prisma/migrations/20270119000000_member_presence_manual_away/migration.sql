-- V1 UI P1.1: a member's own Away switch, kept on their presence row (owner decision D2: per member,
-- in the database, so every device and the assignment worker see it).
--
-- member_presence.manual_away: set only by PUT /api/presence/away for the caller's own row (the
--   existing own_presence_write policy already limits app writes to user_id = app_user_id()).
--   While it is true the member's status stays 'away', so 'basic' auto-assignment (which picks
--   status = 'online') passes them by.
-- touch_presence: same signature, SECURITY INVOKER and grants (CREATE OR REPLACE keeps the ACL); a
--   heartbeat from any tab or device keeps status 'away' while manual_away is set and only moves
--   last_seen_at, so it can never flip the member back to online.
-- Additive: existing rows get false (today's behaviour). The table's RLS policies and table-level
--   grants to bodhinox_app and bodhinox_worker already cover the new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_presence ADD COLUMN manual_away boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION touch_presence(p_status text DEFAULT 'online') RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF app_user_id() IS NULL OR app_account_id() IS NULL THEN RAISE EXCEPTION 'Unauthorized' USING ERRCODE='42501'; END IF;
  INSERT INTO member_presence(user_id,account_id,status,last_seen_at) VALUES(app_user_id(),app_account_id(),p_status,now())
  ON CONFLICT(account_id,user_id) DO UPDATE
    SET status=CASE WHEN member_presence.manual_away THEN 'away' ELSE EXCLUDED.status END,last_seen_at=now();
END $$;
