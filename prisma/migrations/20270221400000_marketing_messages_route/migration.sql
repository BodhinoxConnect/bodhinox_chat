-- v1.4-e: Meta's optimised marketing delivery (Marketing Messages API route), WHATSAPP_MARKETING_API_ENABLED.
--
-- 1. whatsapp_config: the admin's choice per number (marketing_api_enabled, marketing_activity_sharing, both off),
--    Meta's onboarding state of the number's WhatsApp Business Account (a Meta enum such as ONBOARDED; NULL = not
--    known) and the last time Meta refused the route (sends use the normal route for 24 hours after it).
-- 2. messages.send_route and broadcasts.send_route: 'marketing_api' when the route was used, NULL otherwise.
--
-- Additive: constant defaults or nullable, so no table rewrite; the checks are validated in 20270221400100. The
-- tables' grants and RLS policies cover new columns; nothing here is a secret.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221400000_marketing_messages_route.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_config ADD COLUMN marketing_api_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE whatsapp_config ADD COLUMN marketing_activity_sharing boolean NOT NULL DEFAULT false;
ALTER TABLE whatsapp_config ADD COLUMN marketing_api_status text;
ALTER TABLE whatsapp_config ADD COLUMN marketing_api_status_at timestamptz;
ALTER TABLE whatsapp_config ADD COLUMN marketing_api_refused_at timestamptz;
ALTER TABLE whatsapp_config ADD COLUMN marketing_api_refused_code integer;
ALTER TABLE whatsapp_config ADD CONSTRAINT whatsapp_config_marketing_api_status_check
  CHECK (marketing_api_status IS NULL OR (char_length(marketing_api_status) <= 64 AND marketing_api_status ~ '^[A-Z0-9_]+$')) NOT VALID;

ALTER TABLE broadcasts ADD COLUMN send_route text;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_send_route_check
  CHECK (send_route IS NULL OR send_route IN ('marketing_api')) NOT VALID;

ALTER TABLE messages ADD COLUMN send_route text;
ALTER TABLE messages ADD CONSTRAINT messages_send_route_check
  CHECK (send_route IS NULL OR send_route IN ('marketing_api')) NOT VALID;

COMMIT;
