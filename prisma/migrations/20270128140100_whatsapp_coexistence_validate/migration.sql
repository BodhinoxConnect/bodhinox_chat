-- Batch 7: validate the messages.coexistence_origin check that 20270128140000_whatsapp_coexistence
-- added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so message reads and writes
-- continue during the scan. Every existing row is NULL. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages VALIDATE CONSTRAINT messages_coexistence_origin_check;
