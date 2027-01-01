-- Backlog 62: which Page a lead form is on, as the lead sync saw it, so a new ad offers only the forms of its own Page.
-- Empty until the next sync; code from before leaves it alone.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501200100_meta_lead_form_page.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_lead_forms ADD COLUMN page_id text;
ALTER TABLE meta_lead_forms ADD CONSTRAINT meta_lead_forms_page_check CHECK (page_id ~ '^\d{1,32}$') NOT VALID;

COMMIT;
