-- v1.5-a: validates the check added NOT VALID in 20270223400030. Apart from the key above: one busy table per transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
COMMIT;
