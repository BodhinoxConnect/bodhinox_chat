-- left-e (wave 33): validates the check added NOT VALID by 20270312100000_flows_scope_webchat under SHARE UPDATE EXCLUSIVE,
-- so reads and writes on flows continue. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows VALIDATE CONSTRAINT flows_channel_scope_check;
COMMIT;
