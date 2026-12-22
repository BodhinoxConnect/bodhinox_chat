-- left-e (wave 33): validates the check added NOT VALID by 20270312100200_flow_versions_scope_webchat under SHARE UPDATE EXCLUSIVE,
-- so reads and writes on flow_versions continue. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_versions VALIDATE CONSTRAINT flow_versions_channel_scope_check;
COMMIT;
