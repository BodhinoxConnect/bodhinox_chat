-- Backlog 313 c: validates the check 20270411090000 added NOT VALID (a lighter lock, so reads and writes go on).
-- If this fails: prisma migrate resolve --rolled-back 20270411090100_checkout_link_source_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE storefront_sessions VALIDATE CONSTRAINT storefront_sessions_source_check;
COMMIT;
