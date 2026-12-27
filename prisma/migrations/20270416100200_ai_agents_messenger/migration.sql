-- v2.3-g: an AI agent can have the channel 'messenger', and up to four channels. Superset of 20270301200010_webchat_ai_agent_channels.
-- Existing agents keep their channels, so none answers on Messenger by itself. Validated in 20270416100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100200_ai_agents_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_agents DROP CONSTRAINT ai_agents_channels_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE ai_agents ADD CONSTRAINT ai_agents_channels_check
  CHECK (cardinality(channels) BETWEEN 1 AND 4 AND channels <@ ARRAY['whatsapp','instagram','webchat','messenger']::text[]) NOT VALID;

COMMIT;
