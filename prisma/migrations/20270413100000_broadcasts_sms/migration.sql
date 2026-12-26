-- v2.3-b: a campaign may go out by SMS (SMS_CAMPAIGNS_ENABLED, off by default).
-- channel gains 'sms' (a superset, so every row passes). sms_template_id is the saved DLT template (archived, never deleted) of an SMS campaign;
-- its values use template_variables and broadcast_recipients.template_params like the other channels.
-- No foreign key on it: adding one would lock two live tables in one transaction (migrations-lint.test.ts allows one). Templates are archived,
-- never deleted, and every sender reads them by workspace and id; sms_messages, which every SMS needs, does have the composite key.
-- The check is NOT VALID here; 20270413100400_sms_wave41_validate validates it without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100000_broadcasts_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts DROP CONSTRAINT IF EXISTS broadcasts_channel_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270413100400)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_channel_check CHECK (channel IN ('whatsapp', 'instagram', 'sms')) NOT VALID;
ALTER TABLE broadcasts ADD COLUMN sms_template_id uuid;

COMMIT;
