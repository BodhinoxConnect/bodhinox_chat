-- v3.4-d: the deal steps the AI may take: from one stage to another of the same pipeline, and when (one line written by an admin). Acts only
-- while AI_DEAL_STAGES_ENABLED is on. Members read, admins and owners write, the worker only reads. Won and lost are deals.status, not stages:
-- nothing here can name them. Text of the workspace, no customer content. No feed trigger, no realtime publication.
-- The three-column keys keep both stages in this workspace and in this pipeline; a deleted stage or pipeline takes its rows along.
-- Additive: a new, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421300100_ai_deal_moves.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_deal_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  pipeline_id uuid NOT NULL,
  from_stage_id uuid NOT NULL,
  to_stage_id uuid NOT NULL,
  when_text text NOT NULL CHECK (char_length(when_text) BETWEEN 1 AND 160 AND when_text !~ '[[:cntrl:]]'),
  -- The member who saved it (audit only, no key: it stays when the member leaves).
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_deal_moves_step_key UNIQUE (account_id, from_stage_id, to_stage_id),
  CONSTRAINT ai_deal_moves_two_stages CHECK (from_stage_id <> to_stage_id),
  CONSTRAINT ai_deal_moves_from_fkey FOREIGN KEY (account_id, pipeline_id, from_stage_id)
    REFERENCES pipeline_stages(account_id, pipeline_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_deal_moves_to_fkey FOREIGN KEY (account_id, pipeline_id, to_stage_id)
    REFERENCES pipeline_stages(account_id, pipeline_id, id) ON DELETE CASCADE
);
CREATE INDEX ai_deal_moves_to_idx ON ai_deal_moves(account_id, pipeline_id, to_stage_id);

ALTER TABLE ai_deal_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_deal_moves FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_deal_moves FROM PUBLIC;
CREATE POLICY tenant_read ON ai_deal_moves FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON ai_deal_moves FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_delete ON ai_deal_moves FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
-- A save replaces the pipeline's list, so nobody needs UPDATE.
GRANT SELECT, INSERT, DELETE ON ai_deal_moves TO bodhinox_app;
GRANT SELECT ON ai_deal_moves TO bodhinox_worker;

COMMIT;
