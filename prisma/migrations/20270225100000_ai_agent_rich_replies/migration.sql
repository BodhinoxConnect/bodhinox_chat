-- v1.5-d: an AI agent may answer with buttons, a list, or one of the owner's saved messages and approved templates.
-- Off for every agent; used only while AI_RICH_REPLIES_ENABLED is "true". A constant default, so no table rewrite.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270225100000_ai_agent_rich_replies, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agents ADD COLUMN rich_replies boolean NOT NULL DEFAULT false;
COMMIT;
