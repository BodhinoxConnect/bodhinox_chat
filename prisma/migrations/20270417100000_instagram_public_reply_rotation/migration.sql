-- v3.3-a: public reply wordings in turn, per Instagram account (behind IG_PUBLIC_REPLY_V2_ENABLED).
--
-- instagram_public_reply_cursors: one row per Instagram account, locked while a wording is chosen (private-reply.ts), so
-- two comments answered at once never take the same turn.
--   next_index       the next turn, 0 to 59 (60 divides by 1 to 5, so every wording of any list gets the same share).
--   last_text_hash   SHA-256 of the wording last chosen, never the text, so the same wording is not posted twice in a row.
-- Members read; only the worker inserts and updates. Rows go only with their Instagram account (cascade).
-- instagram_accounts.public_reply_min_wordings: the fewest wordings a comment automation must have to be published, set
-- by an admin (1 = no rule). The app role reads it, only the worker writes it; the table already forces RLS.
-- The check is NOT VALID here and validated in 20270417100100. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_public_reply_cursors (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instagram_account_id uuid NOT NULL,
  next_index smallint NOT NULL DEFAULT 0 CHECK (next_index BETWEEN 0 AND 59),
  last_text_hash text CHECK (last_text_hash IS NULL OR last_text_hash ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, instagram_account_id),
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE
);

ALTER TABLE instagram_public_reply_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_public_reply_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_public_reply_cursors FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_insert ON instagram_public_reply_cursors FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_update ON instagram_public_reply_cursors FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
REVOKE ALL ON instagram_public_reply_cursors FROM PUBLIC;
GRANT SELECT ON instagram_public_reply_cursors TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON instagram_public_reply_cursors TO bodhinox_worker;

ALTER TABLE instagram_accounts ADD COLUMN public_reply_min_wordings smallint NOT NULL DEFAULT 1;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_public_reply_min_wordings_check
  CHECK (public_reply_min_wordings BETWEEN 1 AND 5) NOT VALID;
GRANT SELECT (public_reply_min_wordings) ON instagram_accounts TO bodhinox_app;

COMMIT;
