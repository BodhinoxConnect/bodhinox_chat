-- Backlog 62: a login whose ad account has another currency than the ones with a daily limit does not take their number over.
-- budget_cap_needed = it has to get its own before anything new is spent. False for every stored row: nothing changes for them.
-- Members read it; only the worker writes. A constant default: no table rewrite.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501400000_meta_ad_cap_needed.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_connections ADD COLUMN budget_cap_needed boolean NOT NULL DEFAULT false;
GRANT SELECT (budget_cap_needed) ON meta_ad_connections TO bodhinox_app;

COMMIT;
