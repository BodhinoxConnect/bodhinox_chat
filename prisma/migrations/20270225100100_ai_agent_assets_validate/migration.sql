-- v1.5-d: validates the keys added NOT VALID in 20270225100020, 20270225100030 and 20270225100040.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270225100100_ai_agent_assets_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agent_assets VALIDATE CONSTRAINT ai_agent_assets_agent_fkey;
ALTER TABLE ai_agent_assets VALIDATE CONSTRAINT ai_agent_assets_quick_reply_fkey;
ALTER TABLE ai_agent_assets VALIDATE CONSTRAINT ai_agent_assets_template_fkey;
COMMIT;
