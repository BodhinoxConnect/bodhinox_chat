-- A permanent delete lock for a workspace.
--
-- accounts.deletion_locked (boolean, NOT NULL DEFAULT false): a metadata-only add;
--   the previous release ignores it. A locked workspace cannot be deleted:
--   crm_platform_delete_workspace refuses it (locked_workspace), and the purge
--   re-check crm_workspace_purge_check (also run by crm_workspace_purge_finish)
--   answers 'locked_workspace', so neither a platform admin's order nor the owner's
--   own deletion request can erase it, whatever WORKSPACE_PURGE_ENABLED says.
--   There is no console toggle: a lock is set or lifted only by a migration.
-- accounts_protected_flags trigger: the constrained roles (bodhinox_app, _auth,
--   _worker, _platform) cannot set deletion_locked or is_demo on INSERT or change
--   them on UPDATE (they hold table-level UPDATE on accounts). Definer functions and
--   migrations run as the owner and are unaffected.
-- This migration locks the production workspace 6080ae36-f22e-4eac-985f-70e9d7a670bd
--   (a no-op in every other database).
-- crm_platform_delete_workspace, crm_platform_deletion_preview and
--   crm_workspace_purge_check: same signatures, replaced. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE accounts ADD COLUMN deletion_locked boolean NOT NULL DEFAULT false;

CREATE FUNCTION accounts_protected_flags() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF current_user IN ('bodhinox_app', 'bodhinox_auth', 'bodhinox_worker', 'bodhinox_platform') AND (
       (TG_OP = 'INSERT' AND (NEW.deletion_locked OR NEW.is_demo))
    OR (TG_OP = 'UPDATE' AND (NEW.deletion_locked IS DISTINCT FROM OLD.deletion_locked OR NEW.is_demo IS DISTINCT FROM OLD.is_demo))) THEN
    RAISE EXCEPTION 'accounts_protected_flag' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION accounts_protected_flags() FROM PUBLIC;
CREATE TRIGGER accounts_protected_flags BEFORE INSERT OR UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION accounts_protected_flags(); -- additive-exception: row trigger on accounts (one row per workspace); a brief lock at deploy

UPDATE accounts SET deletion_locked = true WHERE id = '6080ae36-f22e-4eac-985f-70e9d7a670bd';

-- ---------------------------------------------------------------------------
-- Same signature as 20261116100000_data_retention; adds the lock.
CREATE OR REPLACE FUNCTION crm_workspace_purge_check(p_account uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE l record; locked boolean;
BEGIN
  IF p_account IS NULL OR NULLIF(current_setting('app.account_id', true), '') IS DISTINCT FROM p_account::text THEN
    RETURN 'scope_mismatch';
  END IF;
  -- Row locks: a concurrent cancel (or a new tenant row's key-share lock) waits, then is re-checked.
  SELECT a.deletion_locked INTO locked FROM accounts a WHERE a.id = p_account FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF locked THEN RETURN 'locked_workspace'; END IF;
  SELECT status, purge_after INTO l FROM account_lifecycle WHERE account_id = p_account FOR UPDATE;
  IF NOT FOUND OR l.status <> 'closing' OR l.purge_after IS NULL OR l.purge_after > now() THEN RETURN 'not_due'; END IF;
  IF EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = p_account
      AND s.provider_subscription_id IS NOT NULL AND s.status NOT IN ('cancelled','suspended','incomplete')) THEN
    RETURN 'live_subscription';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_workspace_purge_check(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_workspace_purge_check(uuid) TO bodhinox_worker;

-- ---------------------------------------------------------------------------
-- Same signature as 20261212000000_platform_delete_workspace; refuses a locked workspace.
CREATE OR REPLACE FUNCTION crm_platform_delete_workspace(p_account uuid, p_admin_email text, p_admin_user uuid, p_admin_account uuid,
  p_confirm_name text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); a accounts%ROWTYPE; prev text;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' OR p_admin_user IS NULL THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  -- The same lock the owner's deletion request takes, before any row lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace-lifecycle:' || p_account::text, 0));
  SELECT * INTO a FROM accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT 1 FROM platform_workspace_deletions d WHERE d.account_id = p_account) THEN
    RETURN jsonb_build_object('created', false);
  END IF;
  IF a.is_demo THEN RAISE EXCEPTION 'demo_workspace' USING ERRCODE = '22023'; END IF;
  IF a.deletion_locked THEN RAISE EXCEPTION 'locked_workspace' USING ERRCODE = '22023'; END IF;
  IF p_admin_account IS NOT NULL AND p_admin_account = p_account THEN RAISE EXCEPTION 'own_workspace' USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = p_account
      AND s.provider_subscription_id IS NOT NULL AND s.status NOT IN ('cancelled','suspended','incomplete')) THEN
    RAISE EXCEPTION 'live_subscription' USING ERRCODE = '22023';
  END IF;
  IF p_confirm_name IS DISTINCT FROM a.name THEN RAISE EXCEPTION 'name_mismatch' USING ERRCODE = '22023'; END IF;

  SELECT l.status INTO prev FROM account_lifecycle l WHERE l.account_id = p_account FOR UPDATE;
  -- An admin hold (suspend fields) is kept, so the workspace still reads as held.
  INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, deletion_requested_by, purge_after)
    VALUES (p_account, 'closing', now(), p_admin_user, now())
    ON CONFLICT (account_id) DO UPDATE SET status = 'closing',
      deletion_requested_at = COALESCE(account_lifecycle.deletion_requested_at, now()),
      deletion_requested_by = COALESCE(account_lifecycle.deletion_requested_by, EXCLUDED.deletion_requested_by),
      purge_after = now();
  INSERT INTO platform_workspace_deletions(account_id, requested_by_user_id, requested_by_email, reason)
    VALUES (p_account, p_admin_user, v_actor, v_reason);
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES ('workspace.purge', p_account, '{}'::jsonb, 'workspace-purge:' || p_account::text || ':ordered', 2)
    ON CONFLICT (dedupe_key) DO NOTHING;
  PERFORM crm_platform_audit(v_actor, 'workspace.deletion_ordered', p_account, p_account::text, v_reason,
    jsonb_build_object('name', a.name, 'previous_status', COALESCE(prev, 'active'), 'requested_by_user_id', p_admin_user));
  RETURN jsonb_build_object('created', true);
END $$;
REVOKE ALL ON FUNCTION crm_platform_delete_workspace(uuid, text, uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_delete_workspace(uuid, text, uuid, uuid, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature as 20261212000000_platform_delete_workspace; adds deletion_locked.
CREATE OR REPLACE FUNCTION crm_platform_deletion_preview(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'is_demo', a.is_demo, 'deletion_locked', a.deletion_locked,
    'live_subscription', EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = a.id
      AND s.provider_subscription_id IS NOT NULL AND s.status NOT IN ('cancelled','suspended','incomplete')),
    'ordered', EXISTS (SELECT 1 FROM platform_workspace_deletions d WHERE d.account_id = a.id),
    'members', (SELECT count(*) FROM account_memberships m WHERE m.account_id = a.id),
    'sole_members', (SELECT count(*) FROM account_memberships m WHERE m.account_id = a.id
      AND NOT EXISTS (SELECT 1 FROM account_memberships o WHERE o.user_id = m.user_id AND o.account_id <> a.id)),
    'contacts', (SELECT count(*) FROM contacts c WHERE c.account_id = a.id),
    'conversations', (SELECT count(*) FROM conversations c WHERE c.account_id = a.id),
    'messages', (SELECT count(*) FROM messages c WHERE c.account_id = a.id),
    'whatsapp_numbers', (SELECT count(*) FROM whatsapp_config c WHERE c.account_id = a.id AND c.status = 'connected'),
    'instagram_accounts', (SELECT count(*) FROM instagram_accounts x WHERE x.account_id = a.id AND x.status <> 'disconnected'))
  FROM accounts a WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_deletion_preview(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_deletion_preview(uuid) TO bodhinox_platform;
