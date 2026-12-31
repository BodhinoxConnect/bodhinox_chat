-- v2.3-b: a store-event rule sends its notice by SMS with this template; NULL means WhatsApp, as every rule until now.
-- No foreign key on it: adding one would lock two live tables in one transaction (migrations-lint.test.ts allows one). Templates are archived,
-- never deleted, and every sender reads them by workspace and id; sms_messages, which every SMS needs, does have the composite key.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100200_commerce_event_rules_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE commerce_event_rules ADD COLUMN sms_template_id uuid;

COMMIT;
