-- v1.4-a: discount codes the worker makes for one customer.
--
-- coupons.auto_source: NULL = made by an admin; else which feature made it ('cart_reminder'). A pattern, not a list, so a
--   later feature adds its own without rebuilding the check.
-- worker_issue: the worker may add only a percent code that works once and ends. It still cannot change or delete a coupon.
-- Additive: a nullable column (no rewrite); the check is validated in 20270220500100. Alone in its file: one busy table
-- per transaction. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270220500010_coupons_auto_source.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE coupons ADD COLUMN auto_source text;
ALTER TABLE coupons ADD CONSTRAINT coupons_auto_source_check
  CHECK (auto_source IS NULL OR auto_source ~ '^[a-z0-9_]{1,32}$') NOT VALID;
CREATE POLICY worker_issue ON coupons FOR INSERT TO bodhinox_worker WITH CHECK (account_id = app_account_id()
  AND auto_source IS NOT NULL AND max_redemptions = 1 AND per_contact_limit = 1 AND ends_at IS NOT NULL AND kind = 'percent'); -- additive-exception: instant (no scan) under the 5s lock_timeout; only adds an insert right for the worker
GRANT INSERT ON coupons TO bodhinox_worker;

COMMIT;
