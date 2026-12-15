-- Date answer (V1 P3 row 11): the one-question "Pick a date" calendar form the Ask question step
-- opens on WhatsApp. A form belongs to one number and that number's WABA, so the calendar form is
-- one per number, made by the app rather than in the forms editor.
--
-- whatsapp_forms.system_kind: NULL for every form a person builds; 'date_picker' for the calendar
--   form. One per (account, number, kind): the partial unique index is built CONCURRENTLY by
--   20270126000100_whatsapp_forms_system_kind_index.
-- system_write: agents set up the calendar from the flow editor (POST
--   /api/whatsapp/numbers/[id]/date-calendar), but tenant_write keeps every form write admin-only. This
--   policy lets an agent write only rows marked with a system_kind, in their own workspace: USING
--   checks the existing row and WITH CHECK the new one, so an agent can neither touch a form a
--   person built nor mark one as a system form. Reads are unchanged (tenant_read).
-- Additive: one nullable column (existing rows read as NULL) and one more permissive policy.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270126000000_whatsapp_forms_system_kind.
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_forms
  ADD COLUMN system_kind text
    CONSTRAINT whatsapp_forms_system_kind_check
    CHECK (system_kind IS NULL OR system_kind IN ('date_picker'));

CREATE POLICY system_write ON whatsapp_forms FOR ALL TO bodhinox_app -- additive-exception: small table; agent writes limited to system-kind rows of the caller's workspace
  USING (account_id=app_account_id() AND system_kind IS NOT NULL AND app_write_allowed('agent'))
  WITH CHECK (account_id=app_account_id() AND system_kind IS NOT NULL AND app_write_allowed('agent'));
