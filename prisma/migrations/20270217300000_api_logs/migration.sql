-- v1.3-o: the API request log and Resend for failed webhook deliveries (behind API_LOGS_ENABLED).
--
-- api_request_log: one row per /api/v1 call made with a known key. No body, query string, IP, phone number or
--   token: only the method, the route template (never the real path), status, duration and the request id (the
--   row's id, also the X-Request-Id response header). 30 days and 100,000 rows per workspace (data.retention_sweep).
--   api_key_id has no foreign key, so a key removed meanwhile never makes a log write fail.
-- webhook_failed_payloads: the encrypted body of an outbound webhook delivery whose last attempt failed, so an admin
--   can send it again. Newest 200 per endpoint, 7 days. The app role cannot read payload_encrypted (column grant):
--   only the worker decrypts it.
-- Admins and owners read both; only the worker role writes. Additive: two new, empty tables, so plain indexes are fine.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE api_request_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id uuid NOT NULL,
  method text NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  route text NOT NULL CHECK (char_length(route) <= 120 AND route ~ '^/api/v1[a-z0-9/:_-]*$'),
  status smallint NOT NULL CHECK (status BETWEEN 100 AND 599),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
-- Settings reads it newest first; the sweep reads the same order.
CREATE INDEX api_request_log_account_created_idx ON api_request_log (account_id, created_at DESC, id DESC);

ALTER TABLE api_request_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_request_log FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_read ON api_request_log FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON api_request_log FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON api_request_log TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON api_request_log TO bodhinox_worker;

CREATE TABLE webhook_failed_payloads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL,
  delivery_id text NOT NULL CHECK (char_length(delivery_id) BETWEEN 1 AND 64),
  event text NOT NULL CHECK (char_length(event) <= 64),
  payload_encrypted text NOT NULL CHECK (char_length(payload_encrypted) <= 1600000),
  resend_requested_at timestamptz,
  resend_count integer NOT NULL DEFAULT 0 CHECK (resend_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, endpoint_id, delivery_id),
  FOREIGN KEY (account_id, endpoint_id) REFERENCES webhook_endpoints(account_id, id) ON DELETE CASCADE
);
-- The per-endpoint trim and the delivery log's Resend state.
CREATE INDEX webhook_failed_payloads_endpoint_idx ON webhook_failed_payloads (account_id, endpoint_id, created_at DESC);

ALTER TABLE webhook_failed_payloads ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_failed_payloads FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_read ON webhook_failed_payloads FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON webhook_failed_payloads FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column but payload_encrypted.
GRANT SELECT (id, account_id, endpoint_id, delivery_id, event, resend_requested_at, resend_count, created_at)
  ON webhook_failed_payloads TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_failed_payloads TO bodhinox_worker;

COMMIT;
