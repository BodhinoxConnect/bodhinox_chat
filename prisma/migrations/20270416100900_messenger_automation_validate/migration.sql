-- v2.3-g: validates what 20270416100000, 100100, 100200, 100400 and 100700 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE
-- EXCLUSIVE, so reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100900_messenger_automation_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows VALIDATE CONSTRAINT flows_channel_scope_check;
ALTER TABLE flow_versions VALIDATE CONSTRAINT flow_versions_channel_scope_check;
ALTER TABLE ai_agents VALIDATE CONSTRAINT ai_agents_channels_check;
ALTER TABLE ai_agent_account_bindings VALIDATE CONSTRAINT ai_agent_account_bindings_channel_check;
ALTER TABLE ai_agent_account_bindings VALIDATE CONSTRAINT ai_agent_account_bindings_target_check;
ALTER TABLE ai_agent_account_bindings VALIDATE CONSTRAINT ai_agent_account_bindings_messenger_fkey;
ALTER TABLE contact_consent_events VALIDATE CONSTRAINT contact_consent_events_channel_check;

COMMIT;
