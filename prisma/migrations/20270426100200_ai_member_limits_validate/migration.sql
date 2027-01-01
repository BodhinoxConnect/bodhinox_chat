-- Backlog 367: validates the key of 20270426100030 (a new, empty table) and the check of 20270426100040 (every row is NULL). Reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270426100200_ai_member_limits_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_member_limits VALIDATE CONSTRAINT ai_member_limits_member_fkey;
ALTER TABLE ai_workspace_settings VALIDATE CONSTRAINT ai_workspace_settings_member_monthly_tokens_check;
COMMIT;
