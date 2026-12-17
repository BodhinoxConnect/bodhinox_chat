-- igp-b: validates the checks added NOT VALID in 20270218500000_instagram_owner_limits (reads the tables, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_dm_hourly_limit_check;
ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_public_reply_hourly_limit_check;
ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_public_reply_post_limit_check;
ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_public_reply_every_n_check;
ALTER TABLE flow_run_events VALIDATE CONSTRAINT flow_run_events_event_type_check;

COMMIT;
