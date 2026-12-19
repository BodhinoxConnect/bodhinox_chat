-- v2.4-i: round-robin position of each DM step that has several wordings (DM_VARIATIONS_ENABLED, default off).
-- One row per (workspace, flow, step), written only when a step with two or more wordings sends with the
-- switch on. next_index cycles 0..59 (60 divides evenly by 1 to 5 wordings). Holds no customer content.
-- Tenancy: composite foreign key keeps the flow inside the row's own workspace; forced row-level security.
-- Members and the worker read their own workspace's rows; only the worker writes.
-- Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE flow_wording_cursors (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id uuid NOT NULL,
  node_key text NOT NULL CHECK (char_length(node_key) BETWEEN 1 AND 200),
  next_index smallint NOT NULL DEFAULT 0 CHECK (next_index BETWEEN 0 AND 59),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, flow_id, node_key),
  CONSTRAINT flow_wording_cursors_flow_fkey FOREIGN KEY (account_id, flow_id)
    REFERENCES flows(account_id, id) ON DELETE CASCADE
);
ALTER TABLE flow_wording_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_wording_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON flow_wording_cursors FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON flow_wording_cursors FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT ON flow_wording_cursors TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON flow_wording_cursors TO bodhinox_worker;

COMMIT;
