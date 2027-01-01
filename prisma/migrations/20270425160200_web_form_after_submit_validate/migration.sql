-- Backlog 189: validates what 20270425160000 and 20270425160100 added NOT VALID.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270425160200_web_form_after_submit_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE web_forms VALIDATE CONSTRAINT web_forms_after_submit_check;
ALTER TABLE web_forms VALIDATE CONSTRAINT web_forms_after_submit_media_fkey;
COMMIT;
