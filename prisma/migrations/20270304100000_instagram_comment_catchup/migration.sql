-- v2.4-a: run an active ig_comment automation again on the last 7 days of comments (behind IG_COMMENT_CATCHUP_ENABLED).
--
-- instagram_comment_catchup_runs: one row per preview an admin asked for.
--   - No comment text, username or sender is stored: only the posts' and the chosen comments' digit ids. The job
--     reads the comments again from Meta and sends exactly the ids frozen at preview, through the live comment path.
--   - public_reply: the trigger's public reply under old comments is an explicit extra the admin ticks at preview;
--     without it the run is DM-only (private-reply.ts postCommentPublicReply answers capped_catchup).
--   - Status moves preview -> queued | cancelled; queued -> running | cancelled | failed; running -> done | failed |
--     cancelled. done, failed and cancelled never change; what was previewed never changes.
--   - At most one queued or running run per Instagram account.
-- Members read; admins insert previews as themselves and move a preview to queued or cancelled; only the worker
-- runs it. requested_by is audit identity (SET NULL when the user is removed). Additive: a new, empty table, so
-- plain indexes are fine. instagram_comment_events.catchup_run_id names the run that recorded or took a comment
-- (FK NOT VALID here, validated in 20270304100010; its index is built concurrently in 20270304100020).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_comment_catchup_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instagram_account_id uuid NOT NULL,
  flow_id uuid NOT NULL,
  flow_version_id uuid NOT NULL,
  media_ids text[] NOT NULL
    CHECK (cardinality(media_ids) BETWEEN 1 AND 10 AND array_to_string(media_ids, ',') ~ '^\d{1,32}(,\d{1,32})*$'),
  comment_ids text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(comment_ids) <= 200
      AND (cardinality(comment_ids) = 0 OR array_to_string(comment_ids, ',') ~ '^\d{1,32}(,\d{1,32})*$')),
  public_reply boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','queued','running','done','failed','cancelled')),
  skipped_window int NOT NULL DEFAULT 0 CHECK (skipped_window >= 0),
  skipped_handled int NOT NULL DEFAULT 0 CHECK (skipped_handled >= 0),
  skipped_own int NOT NULL DEFAULT 0 CHECK (skipped_own >= 0),
  skipped_not_matching int NOT NULL DEFAULT 0 CHECK (skipped_not_matching >= 0),
  skipped_over_cap int NOT NULL DEFAULT 0 CHECK (skipped_over_cap >= 0),
  queued_count int NOT NULL DEFAULT 0 CHECK (queued_count >= 0),
  skipped_at_run int NOT NULL DEFAULT 0 CHECK (skipped_at_run >= 0),
  error_code text CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
  requested_by uuid REFERENCES auth_users(id) ON DELETE SET NULL,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id),
  FOREIGN KEY (account_id, flow_id) REFERENCES flows(account_id, id) ON DELETE CASCADE
);
-- One queued or running run per Instagram account.
CREATE UNIQUE INDEX instagram_comment_catchup_runs_one_active_idx ON instagram_comment_catchup_runs
  (account_id, instagram_account_id) WHERE status IN ('queued','running');
-- The dialog lists a flow's newest runs.
CREATE INDEX instagram_comment_catchup_runs_flow_idx ON instagram_comment_catchup_runs (account_id, flow_id, created_at DESC);
-- The retention sweep.
CREATE INDEX instagram_comment_catchup_runs_created_idx ON instagram_comment_catchup_runs (created_at);

ALTER TABLE instagram_comment_catchup_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_comment_catchup_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_comment_catchup_runs FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_preview ON instagram_comment_catchup_runs FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'preview'
    AND requested_by = app_user_id() AND queued_count = 0 AND skipped_at_run = 0 AND error_code IS NULL
    AND started_at IS NULL AND finished_at IS NULL);
CREATE POLICY admin_start ON instagram_comment_catchup_runs FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'preview')
  WITH CHECK (account_id = app_account_id() AND status IN ('queued','cancelled'));
CREATE POLICY worker_write ON instagram_comment_catchup_runs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON instagram_comment_catchup_runs TO bodhinox_app;
GRANT INSERT (account_id, instagram_account_id, flow_id, flow_version_id, media_ids, comment_ids, public_reply,
  skipped_window, skipped_handled, skipped_own, skipped_not_matching, skipped_over_cap, requested_by)
  ON instagram_comment_catchup_runs TO bodhinox_app;
GRANT UPDATE (status) ON instagram_comment_catchup_runs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON instagram_comment_catchup_runs TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON instagram_comment_catchup_runs FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- For every role, the worker included: only the allowed status moves, a finished run never changes, and what the
-- preview froze never changes (requested_by may only become NULL, when its user is removed).
CREATE FUNCTION instagram_comment_catchup_runs_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
  SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'preview' AND NEW.status IN ('queued','cancelled'))
    OR (OLD.status = 'queued' AND NEW.status IN ('running','cancelled','failed'))
    OR (OLD.status = 'running' AND NEW.status IN ('done','failed','cancelled'))) THEN
    RAISE EXCEPTION 'instagram_comment_catchup_status_transition' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('done','failed','cancelled')
     AND (NEW.status, NEW.queued_count, NEW.skipped_at_run, NEW.error_code, NEW.started_at, NEW.finished_at)
       IS DISTINCT FROM (OLD.status, OLD.queued_count, OLD.skipped_at_run, OLD.error_code, OLD.started_at, OLD.finished_at) THEN
    RAISE EXCEPTION 'instagram_comment_catchup_finished' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.account_id, NEW.instagram_account_id, NEW.flow_id, NEW.flow_version_id, NEW.media_ids, NEW.comment_ids, NEW.public_reply,
       NEW.skipped_window, NEW.skipped_handled, NEW.skipped_own, NEW.skipped_not_matching, NEW.skipped_over_cap)
     IS DISTINCT FROM (OLD.account_id, OLD.instagram_account_id, OLD.flow_id, OLD.flow_version_id, OLD.media_ids, OLD.comment_ids, OLD.public_reply,
       OLD.skipped_window, OLD.skipped_handled, OLD.skipped_own, OLD.skipped_not_matching, OLD.skipped_over_cap)
     OR (NEW.requested_by IS DISTINCT FROM OLD.requested_by AND NEW.requested_by IS NOT NULL) THEN
    RAISE EXCEPTION 'instagram_comment_catchup_fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION instagram_comment_catchup_runs_guard() FROM PUBLIC;
CREATE TRIGGER instagram_comment_catchup_runs_guard BEFORE UPDATE ON instagram_comment_catchup_runs
  FOR EACH ROW EXECUTE FUNCTION instagram_comment_catchup_runs_guard();

-- The run that recorded or took a comment (null for every live comment). Grants on the events table are table-level.
-- commented_at: the comment's own Meta time, set only by a catch-up run. received_at stays the insertion time, so
-- the owner's DM queue and analytics keep their order; the 7-day private-reply window counts from
-- COALESCE(commented_at, received_at).
ALTER TABLE instagram_comment_events ADD COLUMN catchup_run_id uuid;
ALTER TABLE instagram_comment_events ADD COLUMN commented_at timestamptz;
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_catchup_run_fkey
  FOREIGN KEY (account_id, catchup_run_id) REFERENCES instagram_comment_catchup_runs(account_id, id)
  ON DELETE SET NULL (catchup_run_id) NOT VALID;

COMMIT;
