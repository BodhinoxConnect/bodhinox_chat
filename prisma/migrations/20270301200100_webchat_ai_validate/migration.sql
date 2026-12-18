-- v1.5-i: validate the superset channel check added NOT VALID in 20270301200010_webchat_ai_agent_channels.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_agents VALIDATE CONSTRAINT ai_agents_channels_check;

COMMIT;
