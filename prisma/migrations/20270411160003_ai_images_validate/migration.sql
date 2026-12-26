-- Validates the keys added NOT VALID in 20270411160001 and 20270411160002.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411160003_ai_images_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_images VALIDATE CONSTRAINT ai_images_media_fkey;
ALTER TABLE ai_images VALIDATE CONSTRAINT ai_images_member_fkey;
COMMIT;
