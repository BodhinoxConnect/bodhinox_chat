-- v1.4-c: what happened to reminders 2 and 3 of an abandoned checkout.
--
-- commerce_event_followups: one row per store event and step, added only after the step before it was really sent. A
--   settled row is never sent again; 'scheduled' with reason 'outcome_unknown' is an unclear send (Needs review).
--   reason is a code; no message text, link or phone number.
-- Members read, only the worker writes. New, empty table, so plain checks are fine. The key to commerce_events follows in
-- 20270221350020_commerce_event_followups_event_fkey; a row goes with its event, so no retention sweep is needed.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221350010_commerce_event_followups.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE commerce_event_followups (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  step smallint NOT NULL CHECK (step BETWEEN 2 AND 3),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','sent','skipped','failed')),
  reason text CHECK (reason IS NULL OR reason ~ '^[a-z0-9_]{1,64}$'),
  scheduled_for timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (account_id, event_id, step)
);

ALTER TABLE commerce_event_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_event_followups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON commerce_event_followups FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON commerce_event_followups FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON commerce_event_followups TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON commerce_event_followups TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON commerce_event_followups
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
