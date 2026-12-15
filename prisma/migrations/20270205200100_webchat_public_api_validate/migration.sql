SET LOCAL lock_timeout = '5s';
-- Validates the wider check added NOT VALID by 20270205200000_webchat_public_api (SHARE UPDATE EXCLUSIVE).
ALTER TABLE webhook_endpoints VALIDATE CONSTRAINT webhook_endpoints_channels_check;
