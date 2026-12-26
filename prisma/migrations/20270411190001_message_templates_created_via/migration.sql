-- S9: who wrote a template, 'person' or 'ai'. NULL on every template made before this, and on one saved without the AI
-- writer: shown as a person. Set only by POST /api/whatsapp/templates/draft. Additive: one nullable column; the table's
-- row security and grants already cover it. The check is validated in the next file.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411190001_message_templates_created_via, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_templates ADD COLUMN created_via text;
ALTER TABLE message_templates ADD CONSTRAINT message_templates_created_via_check
  CHECK (created_via IS NULL OR created_via IN ('person', 'ai')) NOT VALID; -- validated in 20270411190002
COMMIT;
