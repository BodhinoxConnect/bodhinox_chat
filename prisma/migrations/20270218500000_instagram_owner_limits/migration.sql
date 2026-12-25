-- igp-b: sending limits an admin sets per Instagram account (behind INSTAGRAM_OWNER_LIMITS_ENABLED).
--
-- instagram_accounts, NULL = no limit of the owner's own; the app role reads them, only the worker writes them:
--   dm_hourly_limit             comment DMs per hour (1 to 700; the app's own guard is 700).
--   public_reply_hourly_limit   automatic public replies per hour.
--   public_reply_post_limit     automatic public replies per post.
--   public_reply_every_n        reply publicly to 1 in N comments.
-- The table already forces RLS. The checks are NOT VALID here and validated in 20270218500100. Additive.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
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

COMMIT;
