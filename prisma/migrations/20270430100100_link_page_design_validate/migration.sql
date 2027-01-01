-- Backlog 297: validate the checks added NOT VALID in 20270430100000_link_page_design. The columns are new, so every row passes.
-- VALIDATE lets row writes through.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270430100100_link_page_design_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page VALIDATE CONSTRAINT shop_link_page_button_look_check;
ALTER TABLE shop_link_page VALIDATE CONSTRAINT shop_link_page_background_video_check;
COMMIT;
