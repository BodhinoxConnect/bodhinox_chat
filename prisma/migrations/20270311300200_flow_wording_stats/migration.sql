-- left-c: sends and first replies per wording of a DM step (DM_VARIATIONS_ENABLED, default off).
-- One row per (workspace, flow, step, wording position), written only with the switch on. Holds counts only,
-- no customer content and no contact ids.
-- Tenancy: composite foreign key keeps the flow inside the row's own workspace; forced row-level security.
-- Members and the worker read their own workspace's rows; only the worker writes.
-- Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE flow_wording_stats (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id uuid NOT NULL,
  node_key text NOT NULL CHECK (char_length(node_key) BETWEEN 1 AND 200),
  variant_index smallint NOT NULL CHECK (variant_index BETWEEN 0 AND 4),
  sends integer NOT NULL DEFAULT 0 CHECK (sends >= 0),
  replies integer NOT NULL DEFAULT 0 CHECK (replies >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, flow_id, node_key, variant_index),
  CONSTRAINT flow_wording_stats_flow_fkey FOREIGN KEY (account_id, flow_id)
    REFERENCES flows(account_id, id) ON DELETE CASCADE
);
ALTER TABLE flow_wording_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_wording_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON flow_wording_stats FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON flow_wording_stats FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT ON flow_wording_stats TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON flow_wording_stats TO bodhinox_worker;

COMMIT;
