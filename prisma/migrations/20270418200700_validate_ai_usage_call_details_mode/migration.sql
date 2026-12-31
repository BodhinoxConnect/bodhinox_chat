-- v3.4-b: validates the check added NOT VALID in 20270418200200. Apart from the others: one busy table per transaction.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200700_validate_ai_usage_call_details_mode.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
COMMIT;
