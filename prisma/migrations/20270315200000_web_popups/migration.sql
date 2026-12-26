-- v2.2-f: website pop-ups that collect WhatsApp numbers (WEBCHAT_POPUPS_ENABLED, default off).
-- web_popups: the pop-ups of one chat widget. whatsapp_config_id has no foreign key: the number is checked on save and again
--   when a code is made. Members read, admins write, the worker reads; a pop-up is only ever deleted softly by the app.
-- web_popup_codes: one row per "Get it on WhatsApp" click. The code is claimed by the real sender of the WhatsApp message
--   that carries it. typed_phone is what a visitor typed, never verified and never messaged; it is cleared on the claim.
--   whatsapp_config_id is the number its wa.me link opened (no foreign key either): the message must arrive there, also after
--   the pop-up moved to another number.
--   claim_message_id is the message that claimed it (no foreign key: only compared). Only admins read the rows, only the
--   worker writes them. The key to contacts is added in 20270315200100, its own migration.
-- Additive: two new tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270315200000_web_popups, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE web_popups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  web_widget_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  kind text NOT NULL CHECK (kind IN ('welcome','timed','exit_intent','coupon')),
  enabled boolean NOT NULL DEFAULT false,
  position smallint NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 9),
  whatsapp_config_id uuid NOT NULL,
  content jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(content) <= 8192),
  rules jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(rules) <= 16384),
  message_text text NOT NULL CHECK (char_length(message_text) BETWEEN 1 AND 200),
  reply_text text NOT NULL CHECK (char_length(reply_text) BETWEEN 1 AND 1000),
  created_by uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT web_popups_widget_fkey FOREIGN KEY (account_id, web_widget_id)
    REFERENCES web_widgets(account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, id)
);
CREATE INDEX web_popups_widget_idx ON web_popups (account_id, web_widget_id) WHERE deleted_at IS NULL;

ALTER TABLE web_popups ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_popups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON web_popups FROM PUBLIC;
CREATE POLICY tenant_read ON web_popups FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_write ON web_popups FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON web_popups TO bodhinox_app;
GRANT SELECT ON web_popups TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON web_popups
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE web_popup_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  popup_id uuid NOT NULL,
  whatsapp_config_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-HJ-NP-Z2-9]{8}$'),
  typed_phone text CHECK (typed_phone ~ '^\+[1-9][0-9]{7,14}$'),
  page_path text CHECK (char_length(page_path) <= 300),
  expires_at timestamptz NOT NULL,
  contact_id uuid,
  conversation_id uuid,
  claim_message_id uuid,
  claimed_at timestamptz,
  duplicate boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT web_popup_codes_popup_fkey FOREIGN KEY (account_id, popup_id)
    REFERENCES web_popups(account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, code)
);
CREATE INDEX web_popup_codes_contact_idx ON web_popup_codes (account_id, popup_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX web_popup_codes_recent_idx ON web_popup_codes (account_id, popup_id, created_at DESC);
CREATE INDEX web_popup_codes_expiry_idx ON web_popup_codes (account_id, expires_at) WHERE claimed_at IS NULL;

ALTER TABLE web_popup_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_popup_codes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON web_popup_codes FROM PUBLIC;
CREATE POLICY admin_read ON web_popup_codes FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON web_popup_codes FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON web_popup_codes TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON web_popup_codes TO bodhinox_worker;

COMMIT;
