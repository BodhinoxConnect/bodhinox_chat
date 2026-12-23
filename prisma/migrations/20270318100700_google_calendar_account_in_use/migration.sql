-- v2.2-g: whether any stored calendar connection still uses a Google account. Google's revoke ends the person's whole grant to
-- the app, so disconnecting in one workspace would end the same account's connection in another one. Cross-tenant on purpose:
-- it answers yes or no to the worker role only, never which workspace or member. Connections in 'error' lost their grant already.
-- Additive: one function and the policy its owner needs.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270318100700_google_calendar_account_in_use, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE FUNCTION google_calendar_account_in_use(p_google_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM calendar_connections c WHERE c.google_email = p_google_email AND c.status = 'active')
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY calendar_connections_migration_owner ON calendar_connections FOR SELECT TO %I USING (true)', current_user); -- additive-exception: the table is new in 20270318100000 of the same release, so it is empty and nothing writes to it yet
END $$;
REVOKE ALL ON FUNCTION google_calendar_account_in_use(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION google_calendar_account_in_use(text) TO bodhinox_worker;
COMMIT;
