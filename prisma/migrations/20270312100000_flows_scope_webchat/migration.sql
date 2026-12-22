-- left-e (wave 30): a flow can run on the website chat (flows.channel_scope 'webchat'), behind WEBCHAT_FLOWS_ENABLED.
--
-- The check is a superset of 20261109101000_conversation_channel, so every existing row still passes. It is
-- re-added NOT VALID and validated by 20270312100100_flows_scope_webchat_validate. 'any' keeps meaning
-- WhatsApp and Instagram only. Nothing writes 'webchat' while the switch is off. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows DROP CONSTRAINT IF EXISTS flows_channel_scope_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270312100100)
ALTER TABLE flows ADD CONSTRAINT flows_channel_scope_check
  CHECK (channel_scope IN ('whatsapp','instagram','any','webchat')) NOT VALID;
COMMIT;
