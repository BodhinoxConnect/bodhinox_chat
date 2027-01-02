-- Backlog 62: checks the stored rows against 20270501200100 (all empty). Reads only; blocks no writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_lead_forms VALIDATE CONSTRAINT meta_lead_forms_page_check;

COMMIT;
