-- v2.3-g: a published Messenger flow's snapshot carries the same scope. Superset of 20270312100200_flow_versions_scope_webchat.
-- Validated in 20270416100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100100_flow_versions_scope_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_versions DROP CONSTRAINT flow_versions_channel_scope_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE flow_versions ADD CONSTRAINT flow_versions_channel_scope_check
  CHECK (channel_scope IN ('whatsapp','instagram','any','webchat','messenger')) NOT VALID;

COMMIT;
