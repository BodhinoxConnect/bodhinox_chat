-- Backlog 189: what a web form does after it was sent (WEB_FORMS_ENABLED). after_submit is 'message' (the thank-you text, as before and
-- for every existing form), 'url' (then the visitor goes to after_submit_url) or 'file' (then after_submit_media_id, a file of the media
-- library, can be downloaded). A 'file' form without a file is allowed: the file's row can go (SET NULL in 20270425160100), and the form
-- then shows its message. The app role (admins) and the worker (reads) already have their rights on the whole table.
-- A constant default changes no row. The check is NOT VALID here and validated in 20270425160200.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270425160000_web_form_after_submit, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE web_forms ADD COLUMN after_submit text NOT NULL DEFAULT 'message', ADD COLUMN after_submit_url text, ADD COLUMN after_submit_media_id uuid;
ALTER TABLE web_forms ADD CONSTRAINT web_forms_after_submit_check CHECK (
  after_submit IN ('message','url','file')
  AND (after_submit = 'url') = (after_submit_url IS NOT NULL)
  AND (after_submit_url IS NULL OR (char_length(after_submit_url) <= 2048 AND after_submit_url ~ '^https://'))
  AND (after_submit = 'file' OR after_submit_media_id IS NULL)) NOT VALID;
COMMIT;
