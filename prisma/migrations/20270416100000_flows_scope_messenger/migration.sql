-- v2.3-g: a flow can run on Messenger (flows.channel_scope 'messenger'), behind MESSENGER_AUTOMATION_ENABLED.
-- Superset of 20270312100000_flows_scope_webchat. 'any' keeps meaning WhatsApp and Instagram only: customers never chose Messenger
-- for those flows. Nothing writes 'messenger' while the switch is off. Validated in 20270416100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100000_flows_scope_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows DROP CONSTRAINT flows_channel_scope_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE flows ADD CONSTRAINT flows_channel_scope_check
  CHECK (channel_scope IN ('whatsapp','instagram','any','webchat','messenger')) NOT VALID;

COMMIT;
