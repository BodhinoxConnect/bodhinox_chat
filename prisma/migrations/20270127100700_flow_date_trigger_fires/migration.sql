-- P3 row 10a: the contact_date flow trigger's dedupe (src/lib/flows/contact-event-start.ts). The hourly
-- date sweep records one row per flow, contact and occurrence (the local date, YYYY-MM-DD) in the same
-- transaction as the flow.date_start job it queues (queue before acknowledge), so a later sweep the same
-- day, a retry or a second worker never starts that occurrence again. Ids and a date only: no customer
-- content. Worker-only writes; the app role has no grant. A row goes with its flow, contact or workspace.
SET LOCAL lock_timeout = '5s';

CREATE TABLE flow_date_trigger_fires (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  occurrence_key text NOT NULL CHECK (occurrence_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  fired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, flow_id, contact_id, occurrence_key),
  FOREIGN KEY (account_id, flow_id) REFERENCES flows(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX flow_date_trigger_fires_contact_idx ON flow_date_trigger_fires (account_id, contact_id);

ALTER TABLE flow_date_trigger_fires ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_date_trigger_fires FORCE ROW LEVEL SECURITY;
REVOKE ALL ON flow_date_trigger_fires FROM PUBLIC;
CREATE POLICY worker_write ON flow_date_trigger_fires FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, DELETE ON flow_date_trigger_fires TO bodhinox_worker;
