-- fix-d: how many comments of one Instagram account may be hidden automatically in an hour (comment-auto-hide.ts).
-- Over it a matching comment stays visible. There is always a limit: 1 to 1000, 200 unless an admin changes it.
-- The app role reads it, only the worker writes it. The table already forces RLS.
-- The check is NOT VALID here and validated in 20270308400100. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts ADD COLUMN auto_hide_hourly_limit integer NOT NULL DEFAULT 200;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_auto_hide_hourly_limit_check
  CHECK (auto_hide_hourly_limit BETWEEN 1 AND 1000) NOT VALID;
GRANT SELECT (auto_hide_hourly_limit) ON instagram_accounts TO bodhinox_app;

COMMIT;
