-- Safe resend for chat sends: one row per client_request_id a member put on POST /api/whatsapp/send. The row is
-- written before anything is sent, and a repeat of the same id is answered from it, so it never sends a second message
-- (src/lib/inbox/send-requests.ts).
-- status: claimed (being sent, or the process stopped half way), sent, refused (nothing was delivered; the refusal is
--   kept in http_status, error_code and meta_code), uncertain (never sent again; a person checks the chat).
--   A repeat reads the outbound intent too, so a message the provider accepted is answered as sent.
-- body_hash is a SHA-256 of the request body. No message text, contact or provider text is stored.
-- conversation_id and message_id have no foreign key: the server writes them from rows it read in this workspace, every
--   read joins them with account_id, and a row lives only 31 days (data.retention_sweep).
-- Tenancy: forced row-level security. Only the worker role reads or writes the rows; the app role has no grant.
-- Additive: one new table.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401101200_send_requests, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE send_requests (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  client_request_id uuid NOT NULL,
  conversation_id uuid,
  body_hash text NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed','sent','refused','uncertain')),
  message_id uuid,
  http_status integer CHECK (http_status BETWEEN 400 AND 599),
  error_code text CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
  meta_code text CHECK (meta_code ~ '^-?[0-9]{1,16}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id, client_request_id),
  CHECK (status <> 'refused' OR http_status IS NOT NULL)
);
CREATE INDEX send_requests_created_idx ON send_requests (account_id, created_at);

ALTER TABLE send_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE send_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_all ON send_requests FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON send_requests TO bodhinox_worker;

COMMIT;
