-- Backlog 180: validates the check added in 20270427110000_form_sends. Reads the table once; writes go on meanwhile.
-- If this fails: prisma migrate resolve --rolled-back 20270427110300_form_sends_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_form_sessions VALIDATE CONSTRAINT whatsapp_form_sessions_sent_check;
COMMIT;
