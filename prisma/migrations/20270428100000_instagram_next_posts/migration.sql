-- Backlog 270: several comment automations wait in line for the account's next posts (behind IG_COMMENT_SELLING_ENABLED).
--
-- instagram_next_post_bindings: which post a published ig_comment trigger with post_scope 'next' got. Published flow
-- versions never change, so it lives here and not in trigger_config.
--   - One post goes to one automation (media_key), and one wait gets one post (wait_key: the flow and its next_after, which
--     is stamped when "Your next post" is chosen). Both hold under parallel workers and repeated jobs.
--   - Deleting the automation empties only flow_id: the row stays, so its post is never given to the next one in line.
--   - Ids, the publish time and the instagram.com permalink only: no caption, comment or person.
--   - Members read; only the worker inserts. No update or delete grant to any role: rows go with their Instagram account or
--     workspace (cascades), so no retention sweep is needed.
--
-- crm_instagram_next_post_accounts() lists the workspaces with an active flow whose published version has a "next post"
-- trigger without a post, chosen in the last 30 days, and a live Instagram account. Like
-- crm_instagram_caption_code_accounts() it is SECURITY DEFINER and executable by the worker only, because the scheduler runs
-- before any workspace is chosen; it returns ids only and never casts user JSON.
-- Additive: a new, empty table and a new function. The keys to flows and instagram_accounts follow in their own files.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_next_post_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id uuid,
  next_after timestamptz NOT NULL,
  instagram_account_id uuid NOT NULL,
  media_id text NOT NULL CHECK (media_id ~ '^\d{1,32}$'),
  media_published_at timestamptz NOT NULL,
  permalink text CHECK (permalink IS NULL OR (length(permalink) <= 2048 AND permalink ~ '^https://(www\.)?instagram\.com/')),
  bound_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT instagram_next_post_bindings_media_key UNIQUE (account_id, instagram_account_id, media_id),
  CONSTRAINT instagram_next_post_bindings_wait_key UNIQUE (account_id, flow_id, next_after)
);

ALTER TABLE instagram_next_post_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_next_post_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_next_post_bindings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_insert ON instagram_next_post_bindings FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id());
REVOKE ALL ON instagram_next_post_bindings FROM PUBLIC;
GRANT SELECT ON instagram_next_post_bindings TO bodhinox_app;
GRANT SELECT, INSERT ON instagram_next_post_bindings TO bodhinox_worker;

CREATE FUNCTION crm_instagram_next_post_accounts()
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
        AND t.config->>'post_scope' = 'next'
        AND t.config->>'next_after' ~ '^\d{4}-\d{2}-\d{2}T'
        AND t.config->>'next_after' >= to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
        AND NOT EXISTS (SELECT 1 FROM instagram_next_post_bindings b
          WHERE b.account_id = f.account_id AND b.flow_id = f.id
            AND to_char(b.next_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = t.config->>'next_after'))
  ORDER BY f.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_instagram_next_post_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_instagram_next_post_accounts() TO bodhinox_worker;

COMMIT;
