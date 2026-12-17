-- v1.4-b: the ledger of one-off marketing nudges to a contact (browse reminders now; v1.4-j adds its own kinds).
--
-- kind is a pattern, not a list, so a later feature adds its own without a migration. The unique key has no contact_id on
--   purpose: subject_key must hold an id that belongs to one contact, so merging two contacts can never collide.
-- A settled row is never sent again. No message text, product name, link or phone number.
-- Agents read, only the worker writes. New, empty table, so plain checks and indexes are fine. The key to contacts follows in
--   20270221300030. Settled rows are deleted after 400 days (data.retention_sweep).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221300010_contact_nudges.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE contact_nudges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z0-9_]{1,32}$'),
  subject_key text NOT NULL CHECK (char_length(subject_key) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed','outcome_unknown')),
  reason text CHECK (reason IS NULL OR reason ~ '^[a-z0-9_]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, id),
  UNIQUE (account_id, kind, subject_key)
);
CREATE INDEX contact_nudges_contact_idx ON contact_nudges (account_id, contact_id, kind, created_at DESC);
CREATE INDEX contact_nudges_created_idx ON contact_nudges (account_id, created_at);
COMMENT ON TABLE contact_nudges IS 'One row per nudge decision. subject_key must hold an id owned by one contact (the unique key has no contact_id, so contact merges cannot collide). kind is a pattern, not a list.';

ALTER TABLE contact_nudges ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_nudges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON contact_nudges FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON contact_nudges FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON contact_nudges TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON contact_nudges TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON contact_nudges
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
