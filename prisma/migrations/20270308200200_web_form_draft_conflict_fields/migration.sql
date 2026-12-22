BEGIN;
SET LOCAL lock_timeout = '5s';

-- fix-b: form field ids whose answer differs from what the contact already had, so the contact was not changed.
-- Ids only, never values. Written by the web_forms.save_to job (worker role, table-wide rights); the app role reads
-- this table by column grants, so the new column needs its own.
ALTER TABLE web_form_drafts ADD COLUMN conflict_fields text[] NOT NULL DEFAULT '{}';
GRANT SELECT (conflict_fields) ON web_form_drafts TO bodhinox_app;
COMMIT;
