-- v2.4-d: set up a comment automation before the post exists (behind IG_CAPTION_CODE_ENABLED).
--
-- instagram_caption_code_bindings: an ig_comment trigger with post_scope 'caption_code' waits for the first post
-- published after its code_after whose caption has '#'+caption_code. The worker's poll job (instagram.caption_code_poll)
-- reads the account's newest posts and records which one it is, once. Published flow versions never change, so the
-- binding lives here and not in trigger_config.
--   - No caption is stored: only the post's digit id, its publish time and its instagram.com permalink.
--   - Members read; only the worker inserts, and a code binds once per flow (the unique key, ON CONFLICT DO NOTHING).
--     A binding is keyed by its code, which is random per trigger, and not by trigger_index (kept for information):
--     the index moves when an earlier extra trigger is removed or reordered and the flow is republished.
--   - No update or delete grant to any role: rows go only with their flow or Instagram account (cascades), so no
--     retention sweep is needed.
--
-- crm_instagram_caption_code_accounts() lists the workspaces with an active flow whose published version has an
-- unbound caption-code trigger and an active Instagram account. Like crm_instagram_ai_comment_accounts() it is
-- SECURITY DEFINER and executable by the worker only, because the scheduler runs before any workspace is chosen. It
-- returns ids, nothing else, and never casts user JSON (one bad value must not break every workspace). The 30-day
-- wait limit is compared as ISO text (toISOString output sorts lexically), so an expired or abandoned code stops
-- scheduling polls; TypeScript applies the same limit again.
-- Additive: a new, empty table and a new function.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_caption_code_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id uuid NOT NULL,
  trigger_index smallint NOT NULL CHECK (trigger_index BETWEEN 0 AND 20),
  code text NOT NULL CHECK (code ~ '^bx[a-z0-9]{4}$'),
  instagram_account_id uuid NOT NULL,
  media_id text NOT NULL CHECK (media_id ~ '^\d{1,32}$'),
  media_published_at timestamptz,
  permalink text CHECK (permalink IS NULL OR (length(permalink) <= 2048 AND permalink ~ '^https://(www\.)?instagram\.com/')),
  bound_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT instagram_caption_code_bindings_code_key UNIQUE (account_id, flow_id, code),
  FOREIGN KEY (account_id, flow_id) REFERENCES flows(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE
);

ALTER TABLE instagram_caption_code_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_caption_code_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_caption_code_bindings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_insert ON instagram_caption_code_bindings FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id());
REVOKE ALL ON instagram_caption_code_bindings FROM PUBLIC;
GRANT SELECT ON instagram_caption_code_bindings TO bodhinox_app;
GRANT SELECT, INSERT ON instagram_caption_code_bindings TO bodhinox_worker;

CREATE FUNCTION crm_instagram_caption_code_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT f.account_id
  FROM flows f
  JOIN flow_versions v ON v.account_id = f.account_id AND v.flow_id = f.id AND v.id = f.published_version_id
  WHERE f.status = 'active'
    AND EXISTS (SELECT 1 FROM instagram_accounts a WHERE a.account_id = f.account_id AND a.status = 'active')
    AND EXISTS (
      SELECT 1 FROM (
        SELECT v.trigger_type AS trigger_type, v.trigger_config AS config
        UNION ALL
        SELECT e->>'trigger_type', e->'config'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.extra_triggers) = 'array' THEN v.extra_triggers ELSE '[]'::jsonb END) e
        WHERE jsonb_typeof(e) = 'object'
      ) t
      WHERE t.trigger_type = 'ig_comment' AND jsonb_typeof(t.config) = 'object'
        AND t.config->>'post_scope' = 'caption_code'
        AND t.config->>'code_after' >= to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
        AND NOT EXISTS (SELECT 1 FROM instagram_caption_code_bindings b
          WHERE b.account_id = f.account_id AND b.flow_id = f.id AND b.code = t.config->>'caption_code'))
  ORDER BY f.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_instagram_caption_code_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_instagram_caption_code_accounts() TO bodhinox_worker;

COMMIT;
