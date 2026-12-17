-- spam-a: "Block on WhatsApp" through Meta's block users API: one row per contact and number, holding the latest request
-- and its result. Separate from the in-app block (contacts.blocked_at). "Blocked on WhatsApp" is action 'block', state 'done'.
--   attempt  goes up with every request; a job works only on its own attempt, so an old or repeated job calls nothing
--   state    'calling' is committed before the one call to Meta; an unclear answer stays 'unknown' until an admin asks again
-- Admins and owners write requests; the worker writes the results. Used only while WHATSAPP_BLOCK_USERS_ENABLED is on.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_user_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  whatsapp_config_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('block','unblock')),
  state text NOT NULL CHECK (state IN ('queued','calling','done','failed','unknown')),
  error_code text CHECK (error_code ~ '^[a-z_]{1,40}$'),
  attempt integer NOT NULL DEFAULT 1,
  requested_by uuid,
  requested_at timestamptz NOT NULL DEFAULT now(),
  called_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, contact_id, whatsapp_config_id),
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE
);

ALTER TABLE whatsapp_user_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_user_blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON whatsapp_user_blocks FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON whatsapp_user_blocks FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_touch ON whatsapp_user_blocks FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON whatsapp_user_blocks TO bodhinox_app;
GRANT SELECT ON whatsapp_user_blocks TO bodhinox_worker;
GRANT UPDATE (state, error_code, called_at, finished_at, updated_at) ON whatsapp_user_blocks TO bodhinox_worker;

COMMIT;
