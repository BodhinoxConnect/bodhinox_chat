-- v2.0-h (hand over a ringing call, join a live call, warm transfer).
--
-- whatsapp_calls.ring_user_ids: who a ringing call was sent to (at most 5 members). NULL means the normal ring rule.
-- Read and written only by the worker role: no grant to the app role. The CHECK is NOT VALID here and validated in
-- 20270211800100.
--
-- whatsapp_call_bridges: one teammate (guest) joining a live call through the browser of the member who holds the Meta leg
-- (host). Ids and times only, plus the browsers' own WebRTC descriptions for the few seconds each is needed: the CHECKs
-- tie sdp_offer to 'joining' and sdp_answer to 'answered', so neither outlives the hand-shake. The app role gets no grant
-- and no policy; deliberately no domain_outbox trigger and no realtime publication.
--
-- whatsapp_calls_close_bridges: whatever ends a call (webhook, hang-up, decline, sweep) closes its bridge in the same
-- transaction. Security invoker: only the worker role updates whatsapp_calls, inside a tenant transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_calls ADD COLUMN ring_user_ids uuid[];
ALTER TABLE whatsapp_calls ADD CONSTRAINT whatsapp_calls_ring_user_ids_check
  CHECK (ring_user_ids IS NULL OR cardinality(ring_user_ids) BETWEEN 1 AND 5) NOT VALID;

CREATE TABLE whatsapp_call_bridges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  host_user_id uuid NOT NULL,
  guest_user_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'invited'
    CHECK (status IN ('invited', 'joining', 'answered', 'live', 'ended', 'declined', 'expired')),
  sdp_offer text CHECK (sdp_offer IS NULL OR char_length(sdp_offer) <= 20000),
  sdp_answer text CHECK (sdp_answer IS NULL OR char_length(sdp_answer) <= 20000),
  expires_at timestamptz NOT NULL,
  handed_over_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, call_id) REFERENCES whatsapp_calls(account_id, id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_call_bridges_sdp_offer_step CHECK (sdp_offer IS NULL OR status = 'joining'),
  CONSTRAINT whatsapp_call_bridges_sdp_answer_step CHECK (sdp_answer IS NULL OR status = 'answered'),
  CONSTRAINT whatsapp_call_bridges_two_members CHECK (host_user_id <> guest_user_id),
  CONSTRAINT whatsapp_call_bridges_owner CHECK (owner_user_id IN (host_user_id, guest_user_id))
);

-- One guest per call, and one call per guest.
CREATE UNIQUE INDEX whatsapp_call_bridges_open_call_key ON whatsapp_call_bridges (account_id, call_id)
  WHERE status IN ('invited', 'joining', 'answered', 'live');
CREATE UNIQUE INDEX whatsapp_call_bridges_open_guest_key ON whatsapp_call_bridges (account_id, guest_user_id)
  WHERE status IN ('invited', 'joining', 'answered', 'live');
-- For the cascade when a call is deleted: the indexes above cover open rows only.
CREATE INDEX whatsapp_call_bridges_call_idx ON whatsapp_call_bridges (account_id, call_id);
CREATE INDEX whatsapp_call_bridges_host_idx ON whatsapp_call_bridges (account_id, host_user_id)
  WHERE status IN ('invited', 'joining', 'answered', 'live');

ALTER TABLE whatsapp_call_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_bridges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_bridges FROM PUBLIC;
CREATE POLICY worker_rows ON whatsapp_call_bridges FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON whatsapp_call_bridges TO bodhinox_worker;

CREATE FUNCTION whatsapp_calls_close_bridges() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE whatsapp_call_bridges
  SET status = CASE WHEN status = 'invited' THEN 'expired' ELSE 'ended' END,
    sdp_offer = NULL, sdp_answer = NULL, ended_at = now(), updated_at = now()
  WHERE account_id = NEW.account_id AND call_id = NEW.id AND status IN ('invited', 'joining', 'answered', 'live');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION whatsapp_calls_close_bridges() FROM PUBLIC;
CREATE TRIGGER whatsapp_calls_close_bridges AFTER UPDATE OF status ON whatsapp_calls -- additive-exception: small table, worker-only writes, lock bounded by lock_timeout
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status NOT IN ('ringing', 'accepted', 'dialing'))
  EXECUTE FUNCTION whatsapp_calls_close_bridges();
COMMIT;
