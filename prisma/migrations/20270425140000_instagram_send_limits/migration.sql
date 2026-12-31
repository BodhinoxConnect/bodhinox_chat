-- Backlog 262 and 267: what one Instagram account may send now (behind INSTAGRAM_LIMIT_PROTECTION_ENABLED).
--
-- instagram_accounts, all NULL until used; only the worker writes them:
--   sends_paused_until         Instagram limited the account: no automated send before this time (app role reads).
--   sends_paused_reason        'rate' (a rate limit) or 'blocked' (temporarily blocked) (app role reads).
--   public_reply_refused_at    the last public comment reply Instagram refused (app role reads).
--   send_next_at               the next free place of automated sends, taken with one UPDATE (send-limits.ts).
-- The table already forces RLS. The check is NOT VALID here and validated in 20270425140100. Additive: older code never reads them.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts
  ADD COLUMN sends_paused_until timestamptz,
  ADD COLUMN sends_paused_reason text,
  ADD COLUMN public_reply_refused_at timestamptz,
  ADD COLUMN send_next_at timestamptz;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_sends_paused_reason_check
  CHECK (sends_paused_reason IS NULL OR sends_paused_reason IN ('rate', 'blocked')) NOT VALID;
GRANT SELECT (sends_paused_until, sends_paused_reason, public_reply_refused_at) ON instagram_accounts TO bodhinox_app;

COMMIT;
