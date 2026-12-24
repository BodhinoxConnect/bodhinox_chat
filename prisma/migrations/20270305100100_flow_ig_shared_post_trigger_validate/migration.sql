-- v2.4-b: validate the trigger check that 20270305100000_flow_ig_shared_post_trigger re-added NOT VALID.
-- VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so flow reads and writes continue during the scan.
-- Every existing row already passed the narrower check. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE flows VALIDATE CONSTRAINT flows_trigger_type_check;
COMMIT;
