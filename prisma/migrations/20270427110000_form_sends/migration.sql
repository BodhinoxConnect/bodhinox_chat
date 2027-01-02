-- Backlog 180: form completion reports (behind FORM_REPORTS_ENABLED; both columns stay empty while it is off).
-- A form session is made before the message goes out, so a row alone does not say that the form was sent.
--   whatsapp_message_id  the WhatsApp message that carried the form, saved once WhatsApp accepted it; NULL = refused, unclear, or
--                        from before the switch. Its delivery status is on the row in messages.
--   sent_at              when WhatsApp accepted it. A campaign may send long after the session was made.
-- The table's row-level security and grants cover both columns.
-- Rollback: unset the switch; the columns can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270427110000_form_sends, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_form_sessions
  ADD COLUMN whatsapp_message_id text,
  ADD COLUMN sent_at timestamptz,
  ADD CONSTRAINT whatsapp_form_sessions_sent_check
    CHECK ((whatsapp_message_id IS NULL) = (sent_at IS NULL) AND char_length(whatsapp_message_id) BETWEEN 1 AND 256) NOT VALID; -- validated in 20270427110300
COMMIT;
