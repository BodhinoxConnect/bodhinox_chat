-- v1.3-p: which contact tags a campaign's failure tag created.
--
-- broadcast_failed_tags: one row per contact_tags row a campaign created, so a later delivery removes a tag
--   only when this campaign added it. It points at the exact contact_tags row: a tag that was already there gets
--   no row, and removing the tag, the contact or the campaign removes the row too (no retention sweep needed).
--   dispatched_at is the claim of the one tag_added event (job campaign.failed_tag), so it never runs twice.
-- Members read; only the worker writes. New, empty table, so a plain index is fine. Its keys to contact_tags and
-- broadcasts come in the files after this one.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_failed_tags (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_tag_id uuid NOT NULL,
  broadcast_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  PRIMARY KEY (account_id, contact_tag_id)
);
-- Deleting a campaign.
CREATE INDEX broadcast_failed_tags_broadcast_idx ON broadcast_failed_tags (account_id, broadcast_id);

ALTER TABLE broadcast_failed_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_failed_tags FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON broadcast_failed_tags FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON broadcast_failed_tags FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON broadcast_failed_tags TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON broadcast_failed_tags TO bodhinox_worker;

COMMIT;
