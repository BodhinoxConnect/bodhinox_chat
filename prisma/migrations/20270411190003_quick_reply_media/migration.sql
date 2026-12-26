-- S12 (QUICK_REPLY_MEDIA_ENABLED, off by default): the media library file of a saved reply of kind 'media'. A table of its
-- own, so the key to media_objects and the one to quick_replies each lock one busy table (next files) and text and button
-- replies stay as they are. The type is read from the file. Read by any member; agents and above write, like quick_replies.
-- Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE quick_reply_media (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  quick_reply_id uuid NOT NULL,
  media_id uuid NOT NULL,
  PRIMARY KEY (account_id, quick_reply_id)
);
-- Deleting or sending a file looks its replies up.
CREATE INDEX quick_reply_media_media_idx ON quick_reply_media (account_id, media_id);

ALTER TABLE quick_reply_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE quick_reply_media FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON quick_reply_media FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON quick_reply_media FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT, UPDATE, DELETE ON quick_reply_media TO bodhinox_app;

COMMIT;
