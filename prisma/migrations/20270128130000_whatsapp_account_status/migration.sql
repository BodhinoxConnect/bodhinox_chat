-- WhatsApp onboarding (Tech Provider): account status per number and the
-- finish-setup checklist.
--
-- 1. The six-hourly health sync (src/lib/whatsapp/health-sync.ts) also reads
--    the number's WhatsApp Business Account: whether it has a payment method
--    (WABA primary_funding_id present -> 'added', absent -> 'missing'), the
--    owning business's verification status and the account review status
--    (Meta enum values only). NULL means not known yet, or Meta did not let us
--    read it; a failed read never clears a stored value.
-- 2. onboarded_via: 'embedded_signup' for numbers connected through Meta's
--    Embedded Signup (src/lib/whatsapp/embedded-signup-connect.ts), which get the
--    finish-setup checklist in Settings. Existing rows stay NULL (no checklist).
-- 3. setup_checklist_dismissed_at: an admin hid that checklist for the number.
--
-- Additive: five nullable columns, all existing rows NULL so the CHECKs hold.
-- whatsapp_config's table grants and RLS policies cover new columns; nothing
-- here is a secret.
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_config ADD COLUMN payment_method_status TEXT
  CONSTRAINT whatsapp_config_payment_method_status_check
  CHECK (payment_method_status IS NULL OR payment_method_status IN ('added', 'missing'));
ALTER TABLE whatsapp_config ADD COLUMN business_verification_status TEXT
  CONSTRAINT whatsapp_config_business_verification_status_check
  CHECK (business_verification_status IS NULL OR (char_length(business_verification_status) <= 64 AND business_verification_status ~ '^[A-Z0-9_]+$'));
ALTER TABLE whatsapp_config ADD COLUMN account_review_status TEXT
  CONSTRAINT whatsapp_config_account_review_status_check
  CHECK (account_review_status IS NULL OR (char_length(account_review_status) <= 64 AND account_review_status ~ '^[A-Z0-9_]+$'));
ALTER TABLE whatsapp_config ADD COLUMN onboarded_via TEXT
  CONSTRAINT whatsapp_config_onboarded_via_check
  CHECK (onboarded_via IS NULL OR onboarded_via IN ('embedded_signup'));
ALTER TABLE whatsapp_config ADD COLUMN setup_checklist_dismissed_at TIMESTAMPTZ;
