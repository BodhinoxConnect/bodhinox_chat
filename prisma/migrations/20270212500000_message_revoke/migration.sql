-- v1.1-r (a message deleted by the customer or in the WhatsApp Business app, switch WHATSAPP_MESSAGE_DELETE_ENABLED,
-- off by default). Both columns are written only by the worker (src/lib/whatsapp/message-revoke.ts) while the switch is on.
--
-- deleted_by_customer_at: when the customer deleted the message for everyone (customer rows only).
-- deleted_in_phone_app_at: when the business deleted it in the WhatsApp Business app (team and bot rows only).
--
-- Additive: two nullable columns without a default (no table rewrite). The table's forced RLS policies and
-- table-level grants already cover them. The checks are NOT VALID here and validated in the next migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN deleted_by_customer_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN deleted_in_phone_app_at TIMESTAMPTZ;
ALTER TABLE messages ADD CONSTRAINT messages_deleted_by_customer_check
  CHECK (deleted_by_customer_at IS NULL OR sender_type = 'customer') NOT VALID;
ALTER TABLE messages ADD CONSTRAINT messages_deleted_in_phone_app_check
  CHECK (deleted_in_phone_app_at IS NULL OR sender_type <> 'customer') NOT VALID;
COMMIT;
