-- Backlog 367: the monthly AI token limit of every member without an own one; NULL = none. Additive, no default.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270426100040_ai_settings_member_monthly_tokens.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN member_monthly_tokens bigint;
ALTER TABLE ai_workspace_settings ADD CONSTRAINT ai_workspace_settings_member_monthly_tokens_check
  CHECK (member_monthly_tokens IS NULL OR member_monthly_tokens > 0) NOT VALID; -- validated in 20270426100200

COMMIT;
