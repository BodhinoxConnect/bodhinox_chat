-- spam-a: validates the check added NOT VALID in 20270220300000 and the keys of 20270220300030 and 20270220300040 (a new, empty table).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations VALIDATE CONSTRAINT conversations_spam_reason_check;
ALTER TABLE whatsapp_user_blocks VALIDATE CONSTRAINT whatsapp_user_blocks_contact_fkey;
ALTER TABLE whatsapp_user_blocks VALIDATE CONSTRAINT whatsapp_user_blocks_number_fkey;

COMMIT;
