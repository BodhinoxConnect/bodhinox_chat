-- v1.5-i: ai_agents_channels_check accepts 'webchat' and a third slot. Superset of 20261123005000_ai_multi_agents
-- (the only definition on main: 1..2 of whatsapp, instagram); everything the old check accepted still passes.
-- Added NOT VALID here and validated in 20270301200100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_agents DROP CONSTRAINT ai_agents_channels_check; -- additive-exception: re-added below as a superset (adds 'webchat')
ALTER TABLE ai_agents ADD CONSTRAINT ai_agents_channels_check
  CHECK (cardinality(channels) BETWEEN 1 AND 3 AND channels <@ ARRAY['whatsapp','instagram','webchat']::text[]) NOT VALID;

COMMIT;
