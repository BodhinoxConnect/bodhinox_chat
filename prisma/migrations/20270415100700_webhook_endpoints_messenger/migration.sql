-- v2.3-f: a webhook endpoint can opt in to Messenger chats. Superset of 20270205500000_webchat_public_api: everything the old check
-- accepted still passes, three values are any three different ones, and four are all of them. Existing endpoints keep their
-- channels and never receive a Messenger event. Validated in 20270415100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100700_webhook_endpoints_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE webhook_endpoints DROP CONSTRAINT webhook_endpoints_channels_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE webhook_endpoints ADD CONSTRAINT webhook_endpoints_channels_check
  CHECK (channels <@ ARRAY['whatsapp','instagram','webchat','messenger']::text[] AND (cardinality(channels) BETWEEN 1 AND 2
    OR (cardinality(channels) BETWEEN 3 AND 4 AND cardinality(channels) =
      (channels @> ARRAY['whatsapp'])::int + (channels @> ARRAY['instagram'])::int + (channels @> ARRAY['webchat'])::int + (channels @> ARRAY['messenger'])::int))) NOT VALID;

COMMIT;
