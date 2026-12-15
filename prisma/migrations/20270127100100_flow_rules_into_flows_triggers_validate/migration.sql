-- P3 row 10a: validate the trigger check that 20270127100000_flow_rules_into_flows_triggers re-added NOT VALID.
-- VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so flow reads and writes continue during the scan.
-- Every existing row already passed the narrower check. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows VALIDATE CONSTRAINT flows_trigger_type_check;
