-- v1.5-f: an AI agent may show catalogue products as cards and send a link to a cart it filled.
-- Off for every agent; used only while AI_SELLING_ENABLED (and AI_RICH_REPLIES_ENABLED) is "true". A constant default, so no table rewrite.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270227100000_ai_agent_selling, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agents ADD COLUMN selling boolean NOT NULL DEFAULT false;
COMMIT;
