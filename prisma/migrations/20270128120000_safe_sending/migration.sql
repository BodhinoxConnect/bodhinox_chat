-- Batch 5 (Tech Provider): send safely at volume.
--
-- whatsapp_send_pacing: one row per sending number (Meta phone_number_id) holding the earliest time
-- the next bulk send from it may start. Every campaign pass and automation/flow template send reserves
-- its slot with one INSERT ... ON CONFLICT DO UPDATE (the row lock serializes concurrent reservations
-- across worker processes; the time comes from the database clock), then waits without holding a
-- connection (src/lib/whatsapp/send-pacing.ts). Ids and a time only: no customer content. Worker-only;
-- the app role has no grant. A row goes with its workspace.
--
-- broadcasts.pause_reason: why the system paused a campaign (Meta's spam limit, a payment problem on
-- the WhatsApp Business Account, or a paused/disabled/rejected template), shown on the campaign. Cleared
-- by Resume and by a member's own Pause.
--
-- broadcast_recipients.error_code: Meta's numeric error code for a failed recipient, so a final refusal
-- (131049 marketing limit for this person, 131026 cannot receive) is shown with a clear reason and is
-- left out of "Retry failed". Nullable, no backfill: older rows keep only error_message.
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_send_pacing (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_number_id text NOT NULL CHECK (char_length(phone_number_id) BETWEEN 1 AND 64),
  next_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, phone_number_id)
);

ALTER TABLE whatsapp_send_pacing ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_send_pacing FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_send_pacing FROM PUBLIC;
CREATE POLICY worker_write ON whatsapp_send_pacing FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON whatsapp_send_pacing TO bodhinox_worker;

ALTER TABLE broadcasts ADD COLUMN pause_reason text
  CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable'));

ALTER TABLE broadcast_recipients ADD COLUMN error_code integer;
