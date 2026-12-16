-- v1.1-h (WhatsApp opt-out settings): the workspace's own WhatsApp opt-out / opt-in words, one confirmation reply
-- each way, an optional Resubscribe button under the opt-out reply, and the flag that makes STOP and START count on
-- every channel. Admins write it, members read it, the worker reads it for inbound messages. No row means the
-- built-in words only and no reply. Instagram keeps its own instagram_consent_settings.
--
-- Additive: one new table. Read only while WHATSAPP_CONSENT_SETTINGS_ENABLED is on. keyword_list_ok() is from
-- 20261118000400 (trimmed, lowercased, unique words).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE consent_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  opt_out_keywords text[] NOT NULL DEFAULT '{}' CHECK (COALESCE(keyword_list_ok(opt_out_keywords, 20, 50), false)),
  opt_in_keywords text[] NOT NULL DEFAULT '{}' CHECK (COALESCE(keyword_list_ok(opt_in_keywords, 20, 50), false)),
  opt_out_reply text CHECK (opt_out_reply IS NULL OR (char_length(btrim(opt_out_reply)) >= 1 AND char_length(opt_out_reply) <= 1000)),
  opt_in_reply text CHECK (opt_in_reply IS NULL OR (char_length(btrim(opt_in_reply)) >= 1 AND char_length(opt_in_reply) <= 1000)),
  resubscribe_button boolean NOT NULL DEFAULT false,
  resubscribe_label text CHECK (resubscribe_label IS NULL OR (char_length(btrim(resubscribe_label)) >= 1 AND char_length(resubscribe_label) <= 20)),
  all_channels boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consent_settings_button_needs_reply CHECK (NOT resubscribe_button OR opt_out_reply IS NOT NULL)
);

ALTER TABLE consent_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE consent_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON consent_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON consent_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON consent_settings TO bodhinox_app;
GRANT SELECT ON consent_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON consent_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
