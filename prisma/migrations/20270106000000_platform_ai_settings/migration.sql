-- Platform AI settings (managed AI, PR 3; docs/architecture/bodhinox-functionality.md "Platform AI keys").
--
-- platform_ai_settings holds the platform's own chat and embedding provider, model, endpoint and key:
-- one row per kind ('chat' | 'embedding'). Keys are encrypted by the server (ENCRYPTION_KEY, the helper
-- ai_configs uses) before they reach the database and are decrypted only in the server process.
-- Stored now, used later (embeddings in PR 4, managed chat in PR 5).
--
--   crm_platform_ai_settings()        console read: provider, model, endpoint, status, whether a key is
--                                     set and its last 4 characters, who changed it and when. Never the
--                                     key. bodhinox_platform only (super_admin, permission 'ai_settings').
--   crm_platform_ai_settings_set(...) console write, with a reason and a platform audit row in the same
--                                     transaction. A new key moves the current one to previous_api_key,
--                                     kept until previous_key_expires_at so calls already holding it keep
--                                     working during a rotation. bodhinox_platform only.
--   platform_ai_runtime(kind)         the server's read for making calls: encrypted current key and the
--                                     previous one while it has not expired. bodhinox_worker only (the
--                                     web process reads it through its worker connection, as webhooks do).
--
-- No tenant column: the table is platform-wide. FORCE RLS with no policy for any tenant or console role,
-- no table grants; only the definers above (owner policy) touch it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_ai_settings (
  kind text PRIMARY KEY CHECK (kind IN ('chat', 'embedding')),
  provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200 AND model !~ '[[:space:][:cntrl:]]'),
  base_url text CHECK (base_url IS NULL OR (char_length(base_url) <= 500 AND base_url ~ '^https?://[^[:space:][:cntrl:]]+$')),
  -- Ciphertext from the server's encrypt(); never plain text.
  api_key text CHECK (api_key IS NULL OR char_length(api_key) BETWEEN 20 AND 8192),
  -- The last 4 characters of the plain key, for "ends in …abcd".
  key_hint text CHECK (key_hint IS NULL OR key_hint ~ '^[[:graph:]]{1,4}$'),
  previous_api_key text CHECK (previous_api_key IS NULL OR char_length(previous_api_key) BETWEEN 20 AND 8192),
  previous_key_hint text CHECK (previous_key_hint IS NULL OR previous_key_hint ~ '^[[:graph:]]{1,4}$'),
  previous_key_expires_at timestamptz,
  -- 'disabled': the platform has no key of this kind (no env fallback either).
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  key_changed_at timestamptz,
  updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 3 AND 254 AND updated_by LIKE '%@%'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Anthropic has no embeddings endpoint.
  CHECK (kind = 'chat' OR provider <> 'anthropic'),
  -- An OpenAI-compatible provider needs its endpoint; the native ones use their own.
  CHECK ((provider = 'openai_compatible') = (base_url IS NOT NULL)),
  CHECK (status = 'disabled' OR api_key IS NOT NULL),
  CHECK ((previous_api_key IS NULL) = (previous_key_expires_at IS NULL))
);
ALTER TABLE platform_ai_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_ai_settings FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_ai_settings_owner ON platform_ai_settings FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- The console's view of one row: never a key, only whether one is set and its hint.
CREATE FUNCTION crm_platform_ai_settings_json(r platform_ai_settings) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object('kind', r.kind, 'provider', r.provider, 'model', r.model, 'base_url', r.base_url,
    'status', r.status, 'key_set', r.api_key IS NOT NULL, 'key_hint', r.key_hint,
    'previous_key_hint', CASE WHEN r.previous_key_expires_at > now() THEN r.previous_key_hint END,
    'previous_key_expires_at', CASE WHEN r.previous_key_expires_at > now() THEN r.previous_key_expires_at END,
    'key_changed_at', r.key_changed_at, 'updated_by', r.updated_by, 'updated_at', r.updated_at)
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_settings_json(platform_ai_settings) FROM PUBLIC;

CREATE FUNCTION crm_platform_ai_settings() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(jsonb_agg(crm_platform_ai_settings_json(s) ORDER BY s.kind), '[]'::jsonb) FROM platform_ai_settings s
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_settings() TO bodhinox_platform;

-- Saves one kind. p_api_key NULL keeps the stored key (p_key_hint is then ignored). A new key moves the
-- current one to previous_api_key for p_keep_previous_hours (0..168; 0 drops it now). A provider or
-- endpoint change needs a new key (a stored key is never sent to a different endpoint) and drops the
-- previous one. Nothing changed: no write, no audit row ('changed': false).
-- Refusals: reason_required, invalid_ai_settings, ai_key_required.
CREATE FUNCTION crm_platform_ai_settings_set(p_admin_email text, p_reason text, p_kind text, p_provider text, p_model text,
  p_base_url text, p_api_key text, p_key_hint text, p_keep_previous_hours integer, p_status text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); cur platform_ai_settings%ROWTYPE;
  rec platform_ai_settings%ROWTYPE; found_row boolean; endpoint_changed boolean; new_key boolean := p_api_key IS NOT NULL;
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('chat', 'embedding') OR p_status IS NULL OR p_status NOT IN ('active', 'disabled')
     OR p_keep_previous_hours IS NULL OR p_keep_previous_hours NOT BETWEEN 0 AND 168
     OR (new_key AND p_key_hint IS NULL) THEN
    RAISE EXCEPTION 'invalid_ai_settings' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO cur FROM platform_ai_settings WHERE kind = p_kind FOR UPDATE;
  found_row := FOUND;
  endpoint_changed := found_row AND (cur.provider IS DISTINCT FROM p_provider OR cur.base_url IS DISTINCT FROM NULLIF(trim(p_base_url), ''));
  IF NOT new_key AND (NOT found_row OR cur.api_key IS NULL OR endpoint_changed) AND p_status = 'active' THEN
    RAISE EXCEPTION 'ai_key_required' USING ERRCODE = '22023';
  END IF;
  IF found_row AND NOT new_key AND NOT endpoint_changed AND cur.model = p_model AND cur.status = p_status THEN
    RETURN jsonb_build_object('changed', false, 'settings', crm_platform_ai_settings_json(cur));
  END IF;
  BEGIN
    INSERT INTO platform_ai_settings AS s (kind, provider, model, base_url, api_key, key_hint, previous_api_key, previous_key_hint,
        previous_key_expires_at, status, key_changed_at, updated_by, updated_at)
      VALUES (p_kind, p_provider, p_model, NULLIF(trim(p_base_url), ''),
        CASE WHEN new_key THEN p_api_key WHEN endpoint_changed THEN NULL ELSE cur.api_key END,
        CASE WHEN new_key THEN p_key_hint WHEN endpoint_changed THEN NULL ELSE cur.key_hint END,
        -- previous key: a rotation on the same endpoint keeps the old one for the chosen hours.
        CASE WHEN new_key AND found_row AND NOT endpoint_changed AND cur.api_key IS NOT NULL AND p_keep_previous_hours > 0 THEN cur.api_key
             WHEN NOT new_key AND NOT endpoint_changed AND cur.previous_key_expires_at > now() THEN cur.previous_api_key END,
        CASE WHEN new_key AND found_row AND NOT endpoint_changed AND cur.api_key IS NOT NULL AND p_keep_previous_hours > 0 THEN cur.key_hint
             WHEN NOT new_key AND NOT endpoint_changed AND cur.previous_key_expires_at > now() THEN cur.previous_key_hint END,
        CASE WHEN new_key AND found_row AND NOT endpoint_changed AND cur.api_key IS NOT NULL AND p_keep_previous_hours > 0
               THEN now() + make_interval(hours => p_keep_previous_hours)
             WHEN NOT new_key AND NOT endpoint_changed AND cur.previous_key_expires_at > now() THEN cur.previous_key_expires_at END,
        p_status, CASE WHEN new_key OR endpoint_changed THEN now() ELSE cur.key_changed_at END, email, now())
      ON CONFLICT (kind) DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model, base_url = EXCLUDED.base_url,
        api_key = EXCLUDED.api_key, key_hint = EXCLUDED.key_hint, previous_api_key = EXCLUDED.previous_api_key,
        previous_key_hint = EXCLUDED.previous_key_hint, previous_key_expires_at = EXCLUDED.previous_key_expires_at,
        status = EXCLUDED.status, key_changed_at = EXCLUDED.key_changed_at, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
      RETURNING * INTO rec;
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION 'invalid_ai_settings' USING ERRCODE = '22023';
  END;
  -- Ids, names and flags only: never a key or a key hint.
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'ai_settings.changed', rec.kind, left(reason, 1000), jsonb_build_object('kind', rec.kind,
      'provider', rec.provider, 'model', rec.model, 'status', rec.status, 'key_rotated', new_key,
      'endpoint_changed', endpoint_changed, 'previous_key_until', rec.previous_key_expires_at,
      'before', CASE WHEN found_row THEN jsonb_build_object('provider', cur.provider, 'model', cur.model, 'status', cur.status) END));
  RETURN jsonb_build_object('changed', true, 'settings', crm_platform_ai_settings_json(rec));
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_settings_set(text, text, text, text, text, text, text, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_settings_set(text, text, text, text, text, text, text, text, integer, text) TO bodhinox_platform;

-- The server's read for making calls (encrypted keys; decrypted in the server only). No row: the server
-- falls back to its environment. The previous key only while it has not expired.
CREATE FUNCTION platform_ai_runtime(p_kind text) RETURNS TABLE(provider text, model text, base_url text, status text,
  api_key text, previous_api_key text, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.provider, s.model, s.base_url, s.status, s.api_key,
    CASE WHEN s.previous_key_expires_at > now() THEN s.previous_api_key END, s.updated_at
  FROM platform_ai_settings s WHERE s.kind = p_kind
$$;
REVOKE ALL ON FUNCTION platform_ai_runtime(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_ai_runtime(text) TO bodhinox_worker;
