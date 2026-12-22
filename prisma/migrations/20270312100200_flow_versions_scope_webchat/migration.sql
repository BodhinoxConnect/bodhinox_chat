-- left-e (wave 30): a published website chat flow's snapshot carries the same scope (flow_versions.channel_scope).
--
-- The check is a superset of the column check of 20261110100000_flow_versions, so every existing row still
-- passes. It is re-added NOT VALID and validated by 20270312100300_flow_versions_scope_webchat_validate. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_versions DROP CONSTRAINT IF EXISTS flow_versions_channel_scope_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270312100300)
ALTER TABLE flow_versions ADD CONSTRAINT flow_versions_channel_scope_check
  CHECK (channel_scope IN ('whatsapp','instagram','any','webchat')) NOT VALID;
COMMIT;
