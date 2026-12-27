-- v2.3-g: the consent history knows the channel 'messenger'. Superset of the check of 20270213100000. Validated in 20270416100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100700_consent_events_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_consent_events DROP CONSTRAINT contact_consent_events_channel_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE contact_consent_events ADD CONSTRAINT contact_consent_events_channel_check
  CHECK (channel IN ('whatsapp','instagram','web_chat','sms','all','messenger')) NOT VALID;

COMMIT;
