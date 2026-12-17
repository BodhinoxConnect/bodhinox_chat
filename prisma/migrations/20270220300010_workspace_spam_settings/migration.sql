-- spam-a: the workspace's automatic spam rules (Settings, Inbox). No row, or everything off, means no rule runs.
-- Admins and owners write it through PUT /api/inbox/spam/settings; the worker reads it when a message arrives.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE workspace_spam_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  detect_links boolean NOT NULL DEFAULT false,
  detect_repeats boolean NOT NULL DEFAULT false,
  -- 100 words of 40 characters: 16,000 bytes at 4 bytes a character, plus the spaces between them.
  blocked_words text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(blocked_words) <= 100 AND octet_length(array_to_string(blocked_words, ' ')) <= 16200),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE workspace_spam_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_spam_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON workspace_spam_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON workspace_spam_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON workspace_spam_settings TO bodhinox_app;
GRANT SELECT ON workspace_spam_settings TO bodhinox_worker;

COMMIT;
