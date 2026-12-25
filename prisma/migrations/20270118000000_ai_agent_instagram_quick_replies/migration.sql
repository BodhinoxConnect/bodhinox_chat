-- Instagram AI Phase 3: operator-written quick replies under an agent's Instagram answers.
--
-- ai_agents.instagram_quick_replies: a JSON array of at most 3 button titles (strings). The app
--   validates each title (trimmed, 1-20 characters, unique; src/lib/ai/agents.ts); the database
--   holds the shape and the count. The model never writes it, and the payloads sent to Meta are
--   made on the server from the position, never stored here.
-- Additive: existing rows get '[]' (no buttons, today's behaviour). The table's RLS policies
--   (members and the worker read their workspace, admins write) and grants already cover the
--   new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_agents
  ADD COLUMN instagram_quick_replies jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT ai_agents_instagram_quick_replies_check
    CHECK (jsonb_typeof(instagram_quick_replies) = 'array' AND jsonb_array_length(instagram_quick_replies) <= 3
      AND pg_column_size(instagram_quick_replies) <= 1024);
