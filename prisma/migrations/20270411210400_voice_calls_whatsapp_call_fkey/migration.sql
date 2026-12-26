-- ca1-a: an AI call outlives its WhatsApp call row (whatsapp_call_id becomes NULL).
-- One existing table per file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411210400_voice_calls_whatsapp_call_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE whatsapp_calls IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_whatsapp_call_fkey FOREIGN KEY (account_id, whatsapp_call_id)
  REFERENCES whatsapp_calls(account_id, id) ON DELETE SET NULL (whatsapp_call_id) NOT VALID; -- validated in 20270411210500
COMMIT;
