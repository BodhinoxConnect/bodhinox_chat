-- S10b: two workspace choices beside the opt-out words, saved by PUT /api/account/consent-settings.
--   marketing_enabled    false = no WhatsApp marketing template is sent from this workspace, by anything
--   api_opt_out_enabled  true = a marketing template sent through the public API is refused for a contact who opted out
-- The defaults are how every workspace worked before. Read only while WHATSAPP_CONSENT_SETTINGS_ENABLED is on.
-- Additive: two columns with constant defaults, so the table is not rewritten.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411180000_consent_settings_marketing_api.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE consent_settings
  ADD COLUMN marketing_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN api_opt_out_enabled boolean NOT NULL DEFAULT false;

COMMIT;
