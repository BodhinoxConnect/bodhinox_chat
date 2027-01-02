-- Backlog 297: whether the video behind the link page also plays on phones, behind PAGE_DESIGN_ENABLED. Additive; off for every page, no row
-- is rewritten.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270430200000_link_page_video_phones.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page ADD COLUMN background_video_phones boolean NOT NULL DEFAULT false;
-- UPDATE on this table is granted per column.
GRANT UPDATE (background_video_phones) ON shop_link_page TO bodhinox_app;
COMMIT;
