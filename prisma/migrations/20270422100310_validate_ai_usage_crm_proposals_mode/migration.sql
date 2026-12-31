-- v3.4-e: validates the check of 20270422100210 (every stored row passes: one mode was only added). Reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100310_validate_ai_usage_crm_proposals_mode.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
COMMIT;
