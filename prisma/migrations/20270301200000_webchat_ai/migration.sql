-- v1.5-i: the AI answers in the website chat (WEBCHAT_AI_ENABLED, default off).
-- ai_configs.webchat_auto_reply_enabled: the workspace's website chat AI switch (AI -> Channels), off by default.
-- ai_configs has table-level grants, so no column grant is added; RLS is unchanged.
-- One table per migration: the ai_agents channel check is widened in 20270301200010.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_configs ADD COLUMN webchat_auto_reply_enabled boolean NOT NULL DEFAULT false;

COMMIT;
