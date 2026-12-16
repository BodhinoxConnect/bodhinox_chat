-- Batch D (V1): safe automatic retry of rate-limited sends.
--
-- send_retry_log: one row per automatic-retry event for a WhatsApp send Meta refused with a documented
-- throughput limit (codes 4, 80007, 130429, 131056 on a 4xx response). Campaigns write a 'retrying' row per
-- throttled recipient pass (the existing durable pass-level backoff); flow sends and scheduled replies write
-- 'retrying' rows and one final 'sent' / 'gave_up' / 'stopped' row (lib/jobs/dispatch-retry.ts, at most 2
-- in-process retries). Written only by the worker, best-effort: a failed write never changes a send outcome.
-- Ids, attempt number, outcome and a machine reason code only: no phone number, text or provider message.
-- Members read it (campaign summary line, inbox message info); goes with its workspace, campaign or
-- conversation.
SET LOCAL lock_timeout = '5s';

CREATE TABLE send_retry_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('campaign','flow','scheduled_reply')),
  broadcast_id uuid REFERENCES broadcasts(id) ON DELETE CASCADE,
  recipient_id uuid REFERENCES broadcast_recipients(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  message_id uuid,
  provider_message_id text CHECK (provider_message_id IS NULL OR length(provider_message_id) <= 512),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 100),
  outcome text NOT NULL CHECK (outcome IN ('retrying','sent','gave_up','stopped')),
  reason_code text NOT NULL CHECK (reason_code ~ '^[a-z0-9_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'campaign') = (broadcast_id IS NOT NULL AND recipient_id IS NOT NULL)),
  CHECK (source = 'campaign' OR conversation_id IS NOT NULL)
);

CREATE INDEX send_retry_log_broadcast_idx ON send_retry_log(account_id, broadcast_id, recipient_id)
  WHERE broadcast_id IS NOT NULL;
CREATE INDEX send_retry_log_conversation_idx ON send_retry_log(account_id, conversation_id, created_at DESC)
  WHERE conversation_id IS NOT NULL;

ALTER TABLE send_retry_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE send_retry_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON send_retry_log FROM PUBLIC;
CREATE POLICY tenant_read ON send_retry_log FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON send_retry_log FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON send_retry_log TO bodhinox_app;
GRANT SELECT, INSERT ON send_retry_log TO bodhinox_worker;
