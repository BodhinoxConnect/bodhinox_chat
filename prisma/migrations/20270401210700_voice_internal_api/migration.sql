-- ca1-b: the signed internal API between the voice service and the app. Two new tables and four functions; nothing existing changes.
--
-- voice_internal_receipts: replay protection. One row per signed request: a random number, a key id and a route name, no tenant data.
--   Kept at least 10 minutes; never less than twice the 120 s clock window.
-- voice_call_tokens: one row per issued token, or per claim waiting to be used. Only SHA-256 hashes. slot_until holds a live-call slot;
--   it ends before the token does. The key to voice_calls follows in 20270401210800. The app role gets nothing on either table.
--
-- resolve_voice_call_claim, resolve_voice_call_token: hash -> workspace and row, before a tenant is known. voice_live_calls: one number
-- over all workspaces. voice_knowledge_pack: what a voice agent may know at the start of a call, with the caller's own rights.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401210700_voice_internal_api.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_internal_receipts (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9_-]{22}$'),
  kid text NOT NULL CHECK (kid ~ '^v[0-9a-f]{12}$'),
  route text NOT NULL CHECK (route IN ('claim', 'inbound', 'session', 'knowledge', 'turns', 'metrics', 'recording-url', 'finish')),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voice_internal_receipts_received_idx ON voice_internal_receipts (received_at);
ALTER TABLE voice_internal_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_internal_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_internal_receipts FROM PUBLIC;
CREATE POLICY worker_rows ON voice_internal_receipts FOR ALL TO bodhinox_worker
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON voice_internal_receipts TO bodhinox_worker;

CREATE TABLE voice_call_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  agent_id uuid,
  issue_no smallint NOT NULL DEFAULT 1 CHECK (issue_no BETWEEN 1 AND 3),
  instance_id text CHECK (instance_id ~ '^[A-Za-z0-9_-]{22}$'),
  attempt smallint CHECK (attempt BETWEEN 1 AND 9),
  actions text[] NOT NULL CHECK (cardinality(actions) BETWEEN 1 AND 6 AND actions <@ ARRAY['session', 'knowledge', 'turns', 'metrics', 'recording', 'finish']::text[]),
  claim_hash text UNIQUE CHECK (claim_hash ~ '^[0-9a-f]{64}$'),
  claim_expires_at timestamptz,
  claimed_at timestamptz,
  token_hash text UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz,
  expires_at timestamptz,
  slot_until timestamptz,
  finished_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('reissued', 'operator')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (call_id, issue_no),
  UNIQUE (call_id, instance_id),
  CHECK (claim_hash IS NOT NULL OR token_hash IS NOT NULL),
  CHECK ((claim_hash IS NULL) = (claim_expires_at IS NULL)),
  CHECK (claim_hash IS NULL OR (claimed_at IS NULL) = (token_hash IS NULL)),
  CHECK ((token_hash IS NULL) = (issued_at IS NULL)),
  CHECK ((token_hash IS NULL) = (expires_at IS NULL)),
  CHECK (expires_at IS NULL OR expires_at <= issued_at + interval '20 minutes'),
  CHECK ((instance_id IS NULL) = (attempt IS NULL)),
  CHECK (slot_until IS NULL OR (token_hash IS NOT NULL AND slot_until <= expires_at AND finished_at IS NULL AND revoked_at IS NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
-- At most one usable token or open claim per call.
CREATE UNIQUE INDEX voice_call_tokens_one_live_idx ON voice_call_tokens (call_id) WHERE revoked_at IS NULL;
-- The live-call count.
CREATE INDEX voice_call_tokens_slot_idx ON voice_call_tokens (slot_until) WHERE slot_until IS NOT NULL;
ALTER TABLE voice_call_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_tokens FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_tokens FROM PUBLIC;
CREATE POLICY worker_tenant ON voice_call_tokens FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_call_tokens TO bodhinox_worker;

-- FORCE RLS binds the owner of the look-up functions too. Without this policy they return no rows, and voice_live_calls() returns 0,
-- which would silently turn the live-call limit off. Skipped when the owner bypasses RLS anyway.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_call_tokens_lookup_owner ON voice_call_tokens FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

CREATE FUNCTION resolve_voice_call_claim(p_claim_hash text) RETURNS TABLE (account_id uuid, token_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT t.account_id, t.id FROM voice_call_tokens t WHERE t.claim_hash = p_claim_hash
$$;
CREATE FUNCTION resolve_voice_call_token(p_token_hash text) RETURNS TABLE (account_id uuid, token_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT t.account_id, t.id FROM voice_call_tokens t WHERE t.token_hash = p_token_hash
$$;
CREATE FUNCTION voice_live_calls() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT count(*)::integer FROM voice_call_tokens t WHERE t.slot_until > now()
$$;

-- The customer rule of match_ai_knowledge_fts_v2 (20261111100400): change both together. Questions and answers first, newest first, each
-- complete; then the first chunk of every other document, then every second chunk. total counts every visible chunk.
CREATE FUNCTION voice_knowledge_pack(p_account_id uuid, p_limit integer) RETURNS TABLE (content text, total integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT c.content, (count(*) OVER ())::integer
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.account_id = c.account_id AND d.id = c.document_id
  LEFT JOIN ai_knowledge_sources s ON s.account_id = d.account_id AND s.id = d.source_id
  WHERE c.account_id = p_account_id AND p_account_id = app_account_id()
    AND (s.id IS NULL OR (s.status <> 'disabled' AND s.customer_facing AND s.min_role = 'agent'))
  ORDER BY COALESCE(s.qa, false) DESC, CASE WHEN s.qa THEN 0 ELSE c.chunk_index END, d.updated_at DESC, d.id, c.chunk_index
  LIMIT LEAST(GREATEST(p_limit, 0), 200)
$$;

REVOKE ALL ON FUNCTION resolve_voice_call_claim(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_voice_call_token(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION voice_live_calls() FROM PUBLIC;
REVOKE ALL ON FUNCTION voice_knowledge_pack(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_voice_call_claim(text), resolve_voice_call_token(text), voice_live_calls(),
  voice_knowledge_pack(uuid, integer) TO bodhinox_worker;
COMMIT;
