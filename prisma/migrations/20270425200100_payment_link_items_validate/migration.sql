-- Backlog 332: validates the check of 20270425200000 (every stored row passes: the column is new). VALIDATE CONSTRAINT holds SHARE UPDATE
-- EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425200100_payment_link_items_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE payment_links VALIDATE CONSTRAINT payment_links_items_check;
COMMIT;
