-- v1.1-a: staging and two-replica readiness.
--
-- ops_alert_state: the ops alert hook's state (last status reported, a status waiting for its second
-- check, when the last alert went out, and which replica owns the current 60 s check). One row, shared
-- by every worker replica so a status change is alerted once. Worker only; no tenant data.
--
-- ops_environment + crm_claim_environment: a marker saying whether this database belongs to production
-- or staging. Production stamps 'production' at boot; staging may stamp 'staging' only on an unmarked
-- database with no workspaces, so a staging deploy refuses to start against a copy of production.
-- The row is reached only through the definer function; only the database owner can change it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE ops_alert_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  reported text NOT NULL DEFAULT 'ok' CHECK (reported IN ('ok','degraded','down')),
  pending text CHECK (pending IS NULL OR pending IN ('ok','degraded','down')),
  last_sent_at timestamptz,
  last_check_at timestamptz,
  check_token uuid,
  updated_at timestamptz NOT NULL DEFAULT NOW());
INSERT INTO ops_alert_state(id) VALUES (true);
ALTER TABLE ops_alert_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops_alert_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ops_alert_state FROM PUBLIC;
CREATE POLICY ops_alert_state ON ops_alert_state FOR ALL TO bodhinox_worker USING (true) WITH CHECK (true);
GRANT SELECT, UPDATE ON ops_alert_state TO bodhinox_worker;

CREATE TABLE ops_environment (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  env text NOT NULL CHECK (env IN ('production','staging')),
  claimed_at timestamptz NOT NULL DEFAULT NOW());
ALTER TABLE ops_environment ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops_environment FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ops_environment FROM PUBLIC;
-- No grant to any app role: reached only through the definer function below, which runs as the owner.
-- FORCE applies RLS to the owner too, so the owner needs its own policy (as whatsapp_unroutable_webhooks).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY ops_environment_owner ON ops_environment FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

CREATE FUNCTION crm_claim_environment(p_env text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v text;
BEGIN
  IF p_env IS NULL OR p_env NOT IN ('production','staging') THEN RAISE EXCEPTION 'invalid environment'; END IF;
  INSERT INTO ops_environment(id, env)
    SELECT true, p_env WHERE p_env = 'production' OR NOT EXISTS (SELECT 1 FROM accounts)
    ON CONFLICT (id) DO NOTHING;
  SELECT env INTO v FROM ops_environment WHERE id;
  RETURN v;  -- NULL: staging asked on an unmarked database that already has workspaces
END $$;
REVOKE ALL ON FUNCTION crm_claim_environment(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_claim_environment(text) TO bodhinox_worker;
