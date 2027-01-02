-- Backlog 62: the daily limit for a currency that only further ad accounts of a login have, kept with each of them. The limit of
-- a login's main currency stays in meta_ad_connections.max_daily_budget_minor. NULL = no number: nothing changes for stored rows.
-- Members read it and only the worker writes it, by the table's own policies and grants.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501600000_meta_ad_account_cap.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_accounts ADD COLUMN max_daily_budget_minor bigint;
ALTER TABLE meta_ad_accounts ADD CONSTRAINT meta_ad_accounts_cap_check
  CHECK (max_daily_budget_minor > 0 AND max_daily_budget_minor < 1000000000000000) NOT VALID;

COMMIT;
