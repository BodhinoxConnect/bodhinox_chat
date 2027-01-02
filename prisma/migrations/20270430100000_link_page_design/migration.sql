-- Backlog 297: the look of the link page's buttons and a video behind the page, behind PAGE_DESIGN_ENABLED. Additive; both empty, no row
-- is rewritten. background_video is media:<media_objects.id> of an MP4 in the workspace's library.
-- The checks are NOT VALID here and validated in 20270430100100_link_page_design_validate.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270430100000_link_page_design.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page ADD COLUMN button_look text, ADD COLUMN background_video text;
ALTER TABLE shop_link_page ADD CONSTRAINT shop_link_page_button_look_check
  CHECK (button_look IS NULL OR button_look IN ('filled','soft','shadow','hard')) NOT VALID;
ALTER TABLE shop_link_page ADD CONSTRAINT shop_link_page_background_video_check
  CHECK (background_video IS NULL OR background_video ~ '^media:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') NOT VALID;
-- UPDATE on this table is granted per column.
GRANT UPDATE (button_look, background_video) ON shop_link_page TO bodhinox_app;
COMMIT;
