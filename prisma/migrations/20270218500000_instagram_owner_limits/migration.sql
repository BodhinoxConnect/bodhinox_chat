-- igp-b: sending limits an admin sets per Instagram account (behind INSTAGRAM_OWNER_LIMITS_ENABLED).
--
-- instagram_accounts, NULL = no limit of the owner's own; the app role reads them, only the worker writes them:
--   dm_hourly_limit             comment DMs per hour (1 to 700; the app's own guard is 700).
--   public_reply_hourly_limit   automatic public replies per hour.
--   public_reply_post_limit     automatic public replies per post.
--   public_reply_every_n        reply publicly to 1 in N comments.
-- instagram_comment_events.public_reply_at   when a public reply was reserved or sent; counted per hour and per post.
--                                            Written by the worker, switch on or off.
-- flow_run_events: 'limit_reached' (a reply skipped or waiting because of a limit; not an error). Superset of
--                  20261110101300_phase12_event_checks.
-- The tables already force RLS. Checks are NOT VALID here and validated in 20270218500100. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts
  ADD COLUMN dm_hourly_limit integer,
  ADD COLUMN public_reply_hourly_limit integer,
  ADD COLUMN public_reply_post_limit integer,
  ADD COLUMN public_reply_every_n integer;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_dm_hourly_limit_check
  CHECK (dm_hourly_limit IS NULL OR dm_hourly_limit BETWEEN 1 AND 700) NOT VALID;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_public_reply_hourly_limit_check
  CHECK (public_reply_hourly_limit IS NULL OR public_reply_hourly_limit BETWEEN 1 AND 700) NOT VALID;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_public_reply_post_limit_check
  CHECK (public_reply_post_limit IS NULL OR public_reply_post_limit BETWEEN 1 AND 1000) NOT VALID;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_public_reply_every_n_check
  CHECK (public_reply_every_n IS NULL OR public_reply_every_n BETWEEN 1 AND 100) NOT VALID;
GRANT SELECT (dm_hourly_limit, public_reply_hourly_limit, public_reply_post_limit, public_reply_every_n)
  ON instagram_accounts TO bodhinox_app;

ALTER TABLE instagram_comment_events ADD COLUMN public_reply_at timestamptz;

ALTER TABLE flow_run_events DROP CONSTRAINT flow_run_events_event_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE flow_run_events ADD CONSTRAINT flow_run_events_event_type_check CHECK (event_type IN (
  'started','node_entered','message_sent','reply_received','fallback_fired','handoff','timeout','error','completed',
  'delay_scheduled','input_invalid','attribute_set',
  'api_request','flow_connected','agent_assigned',
  'form_sent','form_submitted',
  'payment_link_sent','payment_received','payment_expired','order_received',
  'ai_replied','ai_handoff',
  'conversion_queued','ad_click',
  'migrated','replayed',
  'limit_reached')) NOT VALID;

COMMIT;
