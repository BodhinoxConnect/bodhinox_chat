-- v3.1-d: a template can be archived (hidden from members' lists and pickers; a send already set up keeps working) and marked for
-- deletion by the queued job (src/lib/whatsapp/template-delete-job.ts). delete_error holds a fixed code, never Meta's text.
-- Additive: four nullable columns without a default, written only while TEMPLATE_ORGANISE_ENABLED is on.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270321300000_template_organise_columns, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_templates
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by uuid,
  ADD COLUMN delete_requested_at timestamptz,
  ADD COLUMN delete_error text;
COMMIT;
