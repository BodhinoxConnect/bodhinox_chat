-- v1.4-m: an A/B campaign that holds back part of its audience and sends those people the better version
-- (CAMPAIGN_AB_TEST_ENABLED).
--
-- broadcast_ab_holdouts: one row per such campaign. hold_percent, metric and wait_hours are the sender's choices;
--   split_at is version A's number of frozen values: a held recipient's template_params is A's values, then B's.
--   state: sampling (the sample is being sent), waiting (until decide_at), needs_choice (a person must pick, why in
--   choice_reason), released (winner_variant_id, decided_by and released_at are set, once). result holds counts only.
-- Members read; only the worker writes. New, empty table. Its keys to broadcasts and broadcast_variants and the
-- recipients' status 'held' come in the files after this one, one busy table per transaction.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270223100000_broadcast_ab_holdouts.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_ab_holdouts (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  broadcast_id uuid NOT NULL,
  hold_percent smallint NOT NULL CHECK (hold_percent BETWEEN 10 AND 50),
  metric text NOT NULL CHECK (metric IN ('read', 'click', 'reply')),
  wait_hours smallint NOT NULL CHECK (wait_hours BETWEEN 1 AND 72),
  split_at smallint NOT NULL CHECK (split_at >= 0),
  state text NOT NULL DEFAULT 'sampling' CHECK (state IN ('sampling', 'waiting', 'needs_choice', 'released')),
  decide_at timestamptz,
  choice_reason text CHECK (choice_reason IN ('small_sample', 'template_unavailable', 'offer_ended')),
  winner_variant_id uuid,
  decided_by text CHECK (decided_by IN ('auto', 'manual')),
  result jsonb,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, broadcast_id),
  CONSTRAINT broadcast_ab_holdouts_released_check CHECK (
    (state = 'released') = (winner_variant_id IS NOT NULL AND decided_by IS NOT NULL AND released_at IS NOT NULL))
);

ALTER TABLE broadcast_ab_holdouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_ab_holdouts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON broadcast_ab_holdouts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON broadcast_ab_holdouts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON broadcast_ab_holdouts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON broadcast_ab_holdouts TO bodhinox_worker;

COMMIT;
