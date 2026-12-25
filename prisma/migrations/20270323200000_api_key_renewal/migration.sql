-- API key expiry, renewal and short-lived tokens (v3.2-c, API_KEY_EXPIRY_ENABLED). Additive: three nullable columns
-- (no table rewrite) and three worker-only functions. crm_resolve_api_key is untouched; it is what runs while the
-- switch is off.
--   previous_key_hash, previous_key_expires_at: the secret replaced by "Renew" and the moment it stops working.
--   expiry_reminded_for: the expiry date the workspace was already told about; another date re-arms the reminder.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE api_keys
  ADD COLUMN previous_key_hash text,
  ADD COLUMN previous_key_expires_at timestamptz,
  ADD COLUMN expiry_reminded_for timestamptz;

-- Auth lookup: the current secret, or the previous one while its 24 hours last.
CREATE FUNCTION crm_resolve_api_key_v2(p_key_hash text)
RETURNS TABLE(id uuid,account_id uuid,scopes text[],revoked_at timestamptz,expires_at timestamptz,created_by uuid,via_previous boolean,previous_key_expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  (SELECT k.id,k.account_id,k.scopes,k.revoked_at,k.expires_at,k.created_by,false,k.previous_key_expires_at
     FROM api_keys k WHERE k.key_hash=p_key_hash)
  UNION ALL
  (SELECT k.id,k.account_id,k.scopes,k.revoked_at,k.expires_at,k.created_by,true,k.previous_key_expires_at
     FROM api_keys k WHERE k.previous_key_hash=p_key_hash AND k.previous_key_expires_at > now())
  LIMIT 1
$$;

-- Token path: the key a short-lived token names.
CREATE FUNCTION crm_resolve_api_key_by_id(p_id uuid)
RETURNS TABLE(id uuid,account_id uuid,scopes text[],revoked_at timestamptz,expires_at timestamptz,created_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT k.id,k.account_id,k.scopes,k.revoked_at,k.expires_at,k.created_by FROM api_keys k WHERE k.id=p_id
$$;

-- Scheduler: workspaces with a key that expires within 7 days and that nobody was told about for that date (ids only).
-- A key whose whole life is 7 days or less is left out: the admin has just chosen that date.
CREATE FUNCTION crm_api_key_expiry_due_accounts() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT k.account_id FROM api_keys k
  WHERE k.revoked_at IS NULL AND k.expires_at > now() AND k.expires_at <= now() + interval '7 days'
    AND k.expires_at > k.created_at + interval '7 days'
    AND k.expiry_reminded_for IS DISTINCT FROM k.expires_at LIMIT 2000
$$;

REVOKE ALL ON FUNCTION crm_resolve_api_key_v2(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm_resolve_api_key_by_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm_api_key_expiry_due_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_resolve_api_key_v2(text),crm_resolve_api_key_by_id(uuid),crm_api_key_expiry_due_accounts() TO bodhinox_worker;
COMMIT;
