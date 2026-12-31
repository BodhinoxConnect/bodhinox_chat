-- v2.3-c: the saved DLT template by which a shop sends its buyers' codes as SMS (SHOP_SMS_CODE_ENABLED, off by default). NULL: on WhatsApp,
-- as until now. The key to sms_templates follows alone in 20270413150350, so that no transaction holds the strong lock of this one on two tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150300_shop_storefronts_sms_code.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_storefronts ADD COLUMN otp_sms_template_id uuid;
GRANT UPDATE (otp_sms_template_id) ON shop_storefronts TO bodhinox_app;

COMMIT;
