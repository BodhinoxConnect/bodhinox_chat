-- Billing phase B: a no-card free trial for new sign-ups, and quarterly billing.
--
-- 1. Interval 'quarter': the interval CHECKs on plan_prices, account_subscriptions
--    and billing_intents are replaced by supersets (NOT VALID, then VALIDATE).
-- 2. billing_trials: one row per person who was given a new-workspace trial
--    (user_id is the key, so a person gets one trial however many workspaces they
--    create, even concurrently). Ids and dates only; no foreign keys, so the record
--    outlives a purged workspace and a purge never hands out a second trial.
--    Written and read only by billing_assign_initial_plan (owner policy); no role
--    has a grant.
-- 3. billing_assign_initial_plan(p_account, p_plan, p_user, p_trial_plan, p_trial_days):
--    with p_plan NULL (NEW_WORKSPACE_PLAN unset), p_trial_days > 0 and a creating
--    user who has never been given a trial and owns no workspace that had one, the
--    new workspace starts on p_trial_plan, status 'trialing', trial_ends_at =
--    now() + p_trial_days, no provider ids, pinned to that plan's current version.
--    Otherwise it behaves exactly as billing_assign_initial_plan(p_account, p_plan).
--    Same guards: only a workspace created in the last hour with no subscription row.
--    The two-argument function is unchanged.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
ALTER TABLE plan_prices DROP CONSTRAINT plan_prices_interval_check; -- additive-exception: replaced below by a superset adding 'quarter'
ALTER TABLE plan_prices ADD CONSTRAINT plan_prices_interval_check CHECK ("interval" IN ('month','quarter','year')) NOT VALID;
ALTER TABLE plan_prices VALIDATE CONSTRAINT plan_prices_interval_check;
ALTER TABLE account_subscriptions DROP CONSTRAINT account_subscriptions_interval_check; -- additive-exception: replaced below by a superset adding 'quarter'
ALTER TABLE account_subscriptions ADD CONSTRAINT account_subscriptions_interval_check CHECK ("interval" IN ('month','quarter','year')) NOT VALID;
ALTER TABLE account_subscriptions VALIDATE CONSTRAINT account_subscriptions_interval_check;
ALTER TABLE billing_intents DROP CONSTRAINT billing_intents_interval_check; -- additive-exception: replaced below by a superset adding 'quarter'
ALTER TABLE billing_intents ADD CONSTRAINT billing_intents_interval_check CHECK ("interval" IN ('month','quarter','year')) NOT VALID;
ALTER TABLE billing_intents VALIDATE CONSTRAINT billing_intents_interval_check;

-- ---------------------------------------------------------------------------
CREATE TABLE billing_trials (
  user_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  plan_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL
);
CREATE INDEX billing_trials_account_idx ON billing_trials(account_id);
ALTER TABLE billing_trials ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_trials FORCE ROW LEVEL SECURITY;
REVOKE ALL ON billing_trials FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY trial_owner ON billing_trials FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- FORCE RLS applies to the definer too: an owner read policy on memberships, so the
-- definer can see which workspaces the creating user owns (skipped for a superuser owner).
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY trial_owner_read ON account_memberships FOR SELECT TO %I USING (true)', current_user); -- additive-exception: owner-only read policy for billing_assign_initial_plan, skipped for a superuser owner
  END IF;
END $$;

-- ---------------------------------------------------------------------------
CREATE FUNCTION billing_assign_initial_plan(p_account uuid, p_plan text, p_user uuid, p_trial_plan text, p_trial_days integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE version_id uuid; inserted integer;
BEGIN
  IF p_plan IS NOT NULL OR p_user IS NULL OR COALESCE(p_trial_days, 0) <= 0 THEN
    RETURN billing_assign_initial_plan(p_account, p_plan);
  END IF;
  IF p_trial_days > 90 THEN RAISE EXCEPTION 'invalid_trial_days' USING ERRCODE = '22023'; END IF;
  SELECT v.id INTO version_id FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
    WHERE p.id = p_trial_plan;
  IF version_id IS NULL THEN RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account AND a.created_at > now() - interval '1 hour')
     OR EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = p_account) THEN
    RETURN false;
  END IF;
  -- One trial per person: never for an owner of a workspace that had one (an ownership
  -- transfer included); the user_id key makes concurrent creates by one person wait and
  -- then insert nothing.
  IF NOT EXISTS (SELECT 1 FROM account_memberships m JOIN billing_trials t ON t.account_id = m.account_id
                 WHERE m.user_id = p_user AND m.role = 'owner' AND m.account_id <> p_account) THEN
    INSERT INTO billing_trials(user_id, account_id, plan_id, ends_at)
      VALUES (p_user, p_account, p_trial_plan, now() + make_interval(days => p_trial_days))
      ON CONFLICT (user_id) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted > 0 THEN
      INSERT INTO account_subscriptions(account_id, plan_id, status, trial_ends_at, plan_version_id)
        VALUES (p_account, p_trial_plan, 'trialing', now() + make_interval(days => p_trial_days), version_id);
      RETURN true;
    END IF;
  END IF;
  RETURN billing_assign_initial_plan(p_account, NULL);
END $$;
REVOKE ALL ON FUNCTION billing_assign_initial_plan(uuid, text, uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_assign_initial_plan(uuid, text, uuid, text, integer) TO bodhinox_auth;
