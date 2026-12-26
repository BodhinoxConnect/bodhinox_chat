-- v3.0-c: validates the check added NOT VALID in 20270319200100_away_reply_mode (reads do not wait, writes do not block).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings VALIDATE CONSTRAINT workspace_inbox_settings_away_reply_mode_check;

COMMIT;
