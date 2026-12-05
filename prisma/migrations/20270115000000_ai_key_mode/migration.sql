-- Managed chat (managed AI PR 5; docs/billing-limits.md "Bodhinox AI and own keys").
--
-- ai_configs.key_mode: 'own' (the workspace's provider, model and key, as before) or 'managed'
-- (Bodhinox AI: the platform chat settings in platform_ai_settings). The default 'own' keeps every
-- existing row exactly as it behaves today; nothing is updated here. A workspace becomes 'managed'
-- only when an admin saves Setup with "Bodhinox AI" (new workspaces, and workspaces without a usable
-- key, get it as the default choice there).
--
-- A managed row needs no stored key: the api_key check is replaced by one that also allows
-- key_mode 'managed' (looser; every existing row satisfies it). A stored own key is kept when a
-- workspace switches to managed, so switching back needs no re-entry.
--
-- platform_ai_chat_failures: when a Bodhinox AI call fails (key refused, out of credit, provider down),
-- the server counts it per workspace, day (IST) and reason code, for the platform console. No customer
-- content, no provider error text. Platform-only: FORCE RLS with an owner policy, no table grants.
--   platform_ai_chat_failure_record(account, code)  the server's write; bodhinox_worker only.
--   crm_platform_ai_chat_failures(days)             the console's read; bodhinox_platform only.
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_configs ADD COLUMN key_mode text NOT NULL DEFAULT 'own';
ALTER TABLE ai_configs ADD CONSTRAINT ai_configs_key_mode_check CHECK (key_mode IN ('own', 'managed')) NOT VALID;
ALTER TABLE ai_configs ADD CONSTRAINT ai_configs_api_key_or_managed_check
  CHECK (provider = 'gemini' OR api_key IS NOT NULL OR key_mode = 'managed') NOT VALID;
ALTER TABLE ai_configs DROP CONSTRAINT ai_configs_api_key_required_check; -- additive-exception: replaced by the looser ai_configs_api_key_or_managed_check above (also allows key_mode 'managed'); no row changes

CREATE TABLE platform_ai_chat_failures (
  account_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  day date NOT NULL,
  code text NOT NULL CHECK (code ~ '^[a-z_]{1,40}$'),
  failures integer NOT NULL DEFAULT 1 CHECK (failures > 0),
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, day, code)
);
CREATE INDEX platform_ai_chat_failures_day_idx ON platform_ai_chat_failures (day DESC, last_at DESC);
ALTER TABLE platform_ai_chat_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_chat_failures FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_ai_chat_failures FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_ai_chat_failures_owner ON platform_ai_chat_failures FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Counts one failed Bodhinox AI call. A workspace that no longer exists is ignored.
CREATE FUNCTION platform_ai_chat_failure_record(p_account uuid, p_code text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_code text := CASE WHEN p_code ~ '^[a-z_]{1,40}$' THEN p_code ELSE 'unknown' END;
BEGIN
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM accounts WHERE id = p_account) THEN RETURN; END IF;
  INSERT INTO platform_ai_chat_failures AS f (account_id, day, code)
  VALUES (p_account, (now() AT TIME ZONE 'Asia/Kolkata')::date, v_code)
  ON CONFLICT (account_id, day, code) DO UPDATE SET failures = f.failures + 1, last_at = now();
END $$;
REVOKE ALL ON FUNCTION platform_ai_chat_failure_record(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_ai_chat_failure_record(uuid, text) TO bodhinox_worker;

-- The last p_days days (1..31, default 7, today included), most recent first, at most 200 rows.
CREATE FUNCTION crm_platform_ai_chat_failures(p_days integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id', r.account_id, 'workspace_name', r.name, 'day', r.day, 'code', r.code,
      'failures', r.failures, 'first_at', r.first_at, 'last_at', r.last_at) ORDER BY r.day DESC, r.last_at DESC), '[]'::jsonb)
  FROM (
    SELECT f.account_id, a.name, f.day, f.code, f.failures, f.first_at, f.last_at
    FROM platform_ai_chat_failures f JOIN accounts a ON a.id = f.account_id
    WHERE f.day > (now() AT TIME ZONE 'Asia/Kolkata')::date - LEAST(GREATEST(COALESCE(p_days, 7), 1), 31)
    ORDER BY f.day DESC, f.last_at DESC LIMIT 200) r
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_chat_failures(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_chat_failures(integer) TO bodhinox_platform;
