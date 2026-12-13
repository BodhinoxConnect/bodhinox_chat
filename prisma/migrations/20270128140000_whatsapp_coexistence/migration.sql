-- Batch 7: WhatsApp Business app coexistence (behind WHATSAPP_COEXISTENCE_ENABLED,
-- src/lib/whatsapp/coexistence-sync.ts and coexistence-webhooks.ts).
--
-- 1. whatsapp_config: a number connected through Embedded Signup while it stays on
--    the WhatsApp Business app (coexistence_onboarded_at), and the two one-time
--    Meta data requests made after connecting (POST /{phone_number_id}/smb_app_data,
--    contacts then history). Each request is an outbound intent: 'pending' ->
--    'dispatching' (claimed before the call) -> 'requested' (Meta's request id kept
--    for support), or 'failed' (Meta refused it) / 'uncertain' (the outcome is not
--    known; never sent again automatically). History then moves to 'importing',
--    'complete' or 'declined' from the history webhook; progress is Meta's 0-100.
--    Written by the worker only. Ids, enum values and a percentage: nothing secret.
-- 2. messages.coexistence_origin: 'history' for a message imported from the
--    business's WhatsApp Business app chat history, 'echo' for one the business sent
--    from the app after connecting. Neither queues inbound actions, so no automation,
--    flow, AI reply or notification runs for them.
-- 3. The first-response SLA clock and first-response stamp skip imported history
--    (an old customer message must not start a clock now). Same bodies otherwise.
--
-- Additive: nullable columns (all existing rows NULL, so the whatsapp_config CHECKs
-- hold), a NOT VALID check on messages (validated in
-- 20270128140100_whatsapp_coexistence_validate) and two replaced trigger functions.
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_config ADD COLUMN coexistence_onboarded_at TIMESTAMPTZ;
ALTER TABLE whatsapp_config ADD COLUMN coexistence_contacts_sync TEXT
  CONSTRAINT whatsapp_config_coexistence_contacts_sync_check
  CHECK (coexistence_contacts_sync IS NULL OR coexistence_contacts_sync IN ('pending', 'dispatching', 'requested', 'failed', 'uncertain'));
ALTER TABLE whatsapp_config ADD COLUMN coexistence_contacts_request_id TEXT
  CONSTRAINT whatsapp_config_coexistence_contacts_request_id_check
  CHECK (coexistence_contacts_request_id IS NULL OR char_length(coexistence_contacts_request_id) <= 200);
ALTER TABLE whatsapp_config ADD COLUMN coexistence_history_sync TEXT
  CONSTRAINT whatsapp_config_coexistence_history_sync_check
  CHECK (coexistence_history_sync IS NULL OR coexistence_history_sync IN
    ('pending', 'dispatching', 'requested', 'importing', 'complete', 'declined', 'failed', 'uncertain'));
ALTER TABLE whatsapp_config ADD COLUMN coexistence_history_request_id TEXT
  CONSTRAINT whatsapp_config_coexistence_history_request_id_check
  CHECK (coexistence_history_request_id IS NULL OR char_length(coexistence_history_request_id) <= 200);
ALTER TABLE whatsapp_config ADD COLUMN coexistence_history_progress SMALLINT
  CONSTRAINT whatsapp_config_coexistence_history_progress_check
  CHECK (coexistence_history_progress IS NULL OR coexistence_history_progress BETWEEN 0 AND 100);
ALTER TABLE whatsapp_config ADD COLUMN coexistence_sync_updated_at TIMESTAMPTZ;

ALTER TABLE messages ADD COLUMN coexistence_origin TEXT;
ALTER TABLE messages ADD CONSTRAINT messages_coexistence_origin_check
  CHECK (coexistence_origin IS NULL OR coexistence_origin IN ('history', 'echo')) NOT VALID;

-- 20261102121000_sla_clock_on_customer_message, plus: imported history never starts the clock.
CREATE OR REPLACE FUNCTION start_conversation_first_response_clock() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.coexistence_origin = 'history' THEN RETURN NULL; END IF;
  UPDATE conversations c SET first_response_due_at = now() + make_interval(mins => s.sla_first_response_minutes)
  FROM workspace_inbox_settings s
  WHERE c.account_id = NEW.account_id AND c.id = NEW.conversation_id
    AND s.account_id = c.account_id AND s.sla_first_response_minutes IS NOT NULL
    AND c.status <> 'closed' AND c.lifecycle_state NOT IN ('bot', 'resolved')
    AND c.first_responded_at IS NULL AND c.first_response_due_at IS NULL;
  RETURN NULL;
END $$;

-- 20261102120000_inbox_premium, plus: an imported business message is not a response now.
-- A reply the business sends from the WhatsApp Business app after connecting ('echo') is one.
CREATE OR REPLACE FUNCTION stamp_conversation_first_response() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.coexistence_origin = 'history' THEN RETURN NULL; END IF;
  UPDATE conversations SET first_responded_at = COALESCE(NEW.created_at, now())
  WHERE account_id = NEW.account_id AND id = NEW.conversation_id
    AND first_responded_at IS NULL AND lifecycle_state <> 'resolved';
  RETURN NULL;
END $$;
