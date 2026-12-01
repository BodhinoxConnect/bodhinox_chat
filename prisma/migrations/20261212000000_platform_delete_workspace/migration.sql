-- Platform console: a super admin permanently deletes a workspace.
--
-- platform_workspace_deletions: one row per workspace a platform admin ordered
--   deleted (who, why, when). No foreign key, so it outlives the workspace (like
--   workspace_purges), and append-only. No grant to any role: it is written only
--   by crm_platform_delete_workspace and read through definers.
-- crm_platform_delete_workspace(account, admin email, admin user, admin's current
--   workspace, typed name, reason): in one call, refuses an unknown workspace
--   (unknown_account), the demo workspace (demo_workspace), the workspace the
--   admin's own session is in (own_workspace), a live provider subscription
--   (live_subscription, the rule crm_workspace_purge_check uses), a typed name that
--   is not exactly the current name (name_mismatch) and a reason outside 10..1000
--   (reason_required); otherwise puts the workspace into 'closing' with
--   purge_after = now() (sends stop at once; works from active, admin_suspended
--   and closing), records the order, audits 'workspace.deletion_ordered' (both
--   trails; workspace name in the detail) and queues the workspace.purge job with
--   the dedupe key 'workspace-purge:<id>:ordered' (the daily scheduler's keys end in
--   a date, so neither drops the other). A repeated order changes nothing and
--   returns created=false.
-- account_lifecycle trigger: once an order exists, a closing workspace cannot leave
--   'closing' or move its purge date (the owner's "cancel deletion" is refused with
--   workspace_deletion_ordered), for every role.
-- crm_workspace_deletion_ordered(account): whether an order exists, for the purge
--   job inside its tenant transaction (worker; refuses another workspace's scope).
--   The purge then runs even while WORKSPACE_PURGE_ENABLED is off.
-- crm_platform_deletion_preview(account): what a deletion removes (counts only) and
--   whether it is refused (demo, live subscription) or already ordered.
-- crm_platform_deletion_orders(accounts[]): which of these workspaces have an order
--   (the Subscribers list shows them as "Deleting").
-- crm_platform_tenant: same signature and return type; adds 'deletion_order'.
-- Platform functions are executable by bodhinox_platform only. Additive.
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_workspace_deletions (
  account_id uuid PRIMARY KEY,
  requested_by_user_id uuid NOT NULL,
  requested_by_email text NOT NULL CHECK (char_length(requested_by_email) BETWEEN 3 AND 254 AND requested_by_email LIKE '%@%'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 1000),
  requested_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE platform_workspace_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_workspace_deletions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_workspace_deletions FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY deletion_owner ON platform_workspace_deletions FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

CREATE FUNCTION platform_workspace_deletions_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'platform_workspace_deletions is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION platform_workspace_deletions_append_only() FROM PUBLIC;
CREATE TRIGGER platform_workspace_deletions_append_only BEFORE UPDATE OR DELETE ON platform_workspace_deletions
  FOR EACH ROW EXECUTE FUNCTION platform_workspace_deletions_append_only();

-- ---------------------------------------------------------------------------
CREATE FUNCTION account_lifecycle_deletion_ordered() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF OLD.status = 'closing' AND (NEW.status <> 'closing' OR NEW.purge_after IS DISTINCT FROM OLD.purge_after)
     AND EXISTS (SELECT 1 FROM platform_workspace_deletions d WHERE d.account_id = OLD.account_id) THEN
    RAISE EXCEPTION 'workspace_deletion_ordered' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION account_lifecycle_deletion_ordered() FROM PUBLIC;
CREATE TRIGGER account_lifecycle_deletion_ordered BEFORE UPDATE ON account_lifecycle
  FOR EACH ROW EXECUTE FUNCTION account_lifecycle_deletion_ordered(); -- additive-exception: row trigger on a small one-row-per-workspace table; a brief lock at deploy

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_delete_workspace(p_account uuid, p_admin_email text, p_admin_user uuid, p_admin_account uuid,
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
CREATE FUNCTION crm_workspace_deletion_ordered(p_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p_account IS NOT NULL AND NULLIF(current_setting('app.account_id', true), '') = p_account::text
    AND EXISTS (SELECT 1 FROM platform_workspace_deletions d WHERE d.account_id = p_account)
$$;
REVOKE ALL ON FUNCTION crm_workspace_deletion_ordered(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_workspace_deletion_ordered(uuid) TO bodhinox_worker;

-- ---------------------------------------------------------------------------
-- Counts only. sole_members: members with no other workspace (they get a new empty
-- workspace of their own the next time they sign in). NULL when the workspace does not exist.
CREATE FUNCTION crm_platform_deletion_preview(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'is_demo', a.is_demo,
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

CREATE FUNCTION crm_platform_deletion_orders(p_accounts uuid[]) RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id FROM platform_workspace_deletions d WHERE d.account_id = ANY(p_accounts[1:100])
$$;
REVOKE ALL ON FUNCTION crm_platform_deletion_orders(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_deletion_orders(uuid[]) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature and return type as 20261209000000_platform_overview_subscriptions; adds deletion_order.
CREATE OR REPLACE FUNCTION crm_platform_tenant(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'slug', a.slug, 'created_at', a.created_at, 'owner_email', u.email,
    'plan_id', CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END,
    'plan_version', v.version,
    'subscription', CASE WHEN s.account_id IS NULL THEN NULL ELSE jsonb_build_object(
      'plan_id', s.plan_id, 'status', s.status, 'interval', s."interval", 'provider', s.provider,
      'has_provider_subscription', s.provider_subscription_id IS NOT NULL,
      'trial_ends_at', s.trial_ends_at, 'plan_version', v.version,
      'current_period_end', s.current_period_end, 'cancel_at_period_end', s.cancel_at_period_end,
      'scheduled_plan', s.scheduled_plan, 'grace_ends_at', s.grace_ends_at, 'suspended_at', s.suspended_at) END,
    'lifecycle', jsonb_build_object('status', COALESCE(l.status, 'active'), 'block_manual', COALESCE(l.block_manual, false),
      'suspended_at', l.suspended_at, 'suspend_reason', l.suspend_reason, 'suspended_by_email', l.suspended_by_email,
      'deletion_requested_at', l.deletion_requested_at, 'purge_after', l.purge_after),
    'deletion_order', (SELECT jsonb_build_object('requested_at', d.requested_at, 'requested_by_email', d.requested_by_email)
      FROM platform_workspace_deletions d WHERE d.account_id = a.id),
    'members', (SELECT COALESCE(jsonb_object_agg(r.role, r.n), '{}'::jsonb)
      FROM (SELECT m.role, count(*) AS n FROM account_memberships m WHERE m.account_id = a.id GROUP BY m.role) r),
    'usage', (SELECT COALESCE(jsonb_object_agg(c.metric, c.value), '{}'::jsonb) FROM usage_counters c
      WHERE c.account_id = a.id AND c.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')),
    'open_reconciliation_items', (SELECT count(*) FROM billing_reconciliation_items i WHERE i.account_id = a.id AND i.status = 'open'),
    'support_grants', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', g.id, 'requested_by_email', g.requested_by_email,
        'status', CASE WHEN g.status = 'approved' AND g.expires_at <= now() THEN 'expired' ELSE g.status END,
        'requested_at', g.requested_at, 'expires_at', g.expires_at) ORDER BY g.requested_at DESC), '[]'::jsonb)
      FROM (SELECT * FROM support_grants g0 WHERE g0.account_id = a.id ORDER BY g0.requested_at DESC LIMIT 20) g))
  FROM accounts a
  LEFT JOIN auth_users u ON u.id = a.owner_user_id
  LEFT JOIN account_subscriptions s ON s.account_id = a.id
  LEFT JOIN plan_versions v ON v.id = s.plan_version_id
  LEFT JOIN account_lifecycle l ON l.account_id = a.id
  WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenant(uuid) TO bodhinox_platform;
