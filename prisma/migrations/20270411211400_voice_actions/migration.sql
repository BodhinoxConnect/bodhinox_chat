-- ca2-b: what an AI agent does during a call (VOICE_ACTIONS_ENABLED, default off).
--
-- voice_action_runs: one row per call and step of the voice service. The unique key makes a repeated request return the first result
--   and never act twice. 'started' is committed before anything outside the database happens; 'uncertain' waits in Needs review.
--   Names, ids, codes and states only, never a caller's words. The contact is that of the call and is named nowhere else, so a merge
--   moves the rows with the call. ref_id is the booking, task or deal: no key, so its delete never waits for a call.
-- Only the worker writes. The rows go with the call (cascade), and the hourly retention step deletes them with the transcript.
-- voice_agent_profiles.allowed_actions: what this agent may do. Empty, so nothing is allowed until an admin chooses.
-- Deliberately no domain_outbox trigger and no realtime publication.
-- The two wider checks are validated in 20270411211600. Both tables are written by AI calls only, which are off.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211400_voice_actions.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_action_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  -- The voice service's own key for one attempt to do one thing.
  step text NOT NULL CHECK (step ~ '^[A-Za-z0-9_-]{1,64}$'),
  action text NOT NULL CHECK (action ~ '^[a-z_]{1,40}$'),
  -- simulated: a browser test call, nothing was done.
  state text NOT NULL CHECK (state IN ('started', 'done', 'refused', 'uncertain', 'simulated')),
  code text NOT NULL CHECK (code ~ '^[a-z0-9_]{1,60}$'),
  ref_id uuid,
  -- While 'started': the request that works on it has until then. Past it, or null, the next request with the step finishes it.
  busy_until timestamptz,
  -- What was asked, as a fingerprint: only the same request may finish an unfinished step.
  input_hash text CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT voice_action_runs_call_step_key UNIQUE (account_id, call_id, step),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE
);
-- Needs review lists the unfinished ones.
CREATE INDEX voice_action_runs_started_idx ON voice_action_runs (account_id, created_at) WHERE state = 'started';
ALTER TABLE voice_action_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_action_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_action_runs FROM PUBLIC;
CREATE POLICY tenant_read ON voice_action_runs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_action_runs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_action_runs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_action_runs TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_action_runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE voice_agent_profiles ADD COLUMN allowed_actions text[] NOT NULL DEFAULT '{}';
ALTER TABLE voice_agent_profiles ADD CONSTRAINT voice_agent_profiles_allowed_actions_check
  CHECK (cardinality(allowed_actions) <= 30) NOT VALID;

-- The new route and what a call's token may do there.
ALTER TABLE voice_internal_receipts DROP CONSTRAINT voice_internal_receipts_route_check; -- additive-exception: replaced below, in the same transaction, by a superset of the old list.
ALTER TABLE voice_internal_receipts ADD CONSTRAINT voice_internal_receipts_route_check
  CHECK (route IN ('claim', 'inbound', 'session', 'knowledge', 'turns', 'metrics', 'recording-url', 'finish', 'actions')) NOT VALID;
ALTER TABLE voice_call_tokens DROP CONSTRAINT voice_call_tokens_actions_check; -- additive-exception: replaced below, in the same transaction, by a superset of the old list.
ALTER TABLE voice_call_tokens ADD CONSTRAINT voice_call_tokens_actions_check
  CHECK (cardinality(actions) BETWEEN 1 AND 7 AND actions <@ ARRAY['session', 'knowledge', 'turns', 'metrics', 'recording', 'finish', 'actions']::text[]) NOT VALID;
COMMIT;
