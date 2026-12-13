-- Batch 4: validate the broadcasts_pause_reason_check that 20270128150000 re-added NOT VALID.
-- VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so campaigns keep being written during the scan.
-- Every existing value is in the previous, narrower list. Additive.
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_pause_reason_check;
