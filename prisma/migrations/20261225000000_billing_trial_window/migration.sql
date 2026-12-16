-- A 7-day no-card trial that becomes 14 days with a payment method.
--
-- billing_trial_window(p_account): the start and original end of the workspace's no-card trial
-- (billing_trials), for checkout (the first charge is deferred to start + N days) and the billing
-- overview. billing_trials stays readable only by its owner; this definer returns dates for the
-- workspace of the caller's tenant scope only (app.account_id must equal p_account), nothing else.
-- Additive: no table changes, no existing trial_ends_at is touched.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION billing_trial_window(p_account uuid) RETURNS TABLE(started_at timestamptz, ends_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF p_account IS NULL OR NULLIF(current_setting('app.account_id', true), '') IS DISTINCT FROM p_account::text THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT t.started_at, t.ends_at FROM billing_trials t WHERE t.account_id = p_account ORDER BY t.started_at LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION billing_trial_window(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_trial_window(uuid) TO bodhinox_app, bodhinox_worker;
