-- v2.4-h: Instagram account and audience insights (behind IG_INSIGHTS_ENABLED).
--
-- instagram_insights_daily: one row per workspace, Instagram account and UTC day, written only by the daily job
-- instagram.insights_sync (src/lib/instagram/account-insights.ts), which reads Meta's /{ig-user-id}/insights.
--   - Counts only: total followers, new followers, reach, and the audience breakdowns (age, gender, city; at most
--     45 entries each, as Meta gives them). No customer content, no token.
--   - A null figure is "Meta gave nothing" (small accounts, data not ready), never 0. A rerun on the same day updates
--     the row (COALESCE keeps a stored figure when a later call fails); it never duplicates it.
--   - status 'no_permission': the account's grant lacks the insights permission (reconnect and allow insights).
--   - Rows older than 400 days are swept (src/lib/jobs/data-retention.ts).
-- Members read; only the worker writes. Additive: a new, empty table, so plain indexes are fine.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_insights_daily (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instagram_account_id uuid NOT NULL,
  day date NOT NULL,
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','no_permission')),
  followers_total integer CHECK (followers_total IS NULL OR followers_total >= 0),
  new_followers integer CHECK (new_followers IS NULL OR new_followers >= 0),
  reach integer CHECK (reach IS NULL OR reach >= 0),
  audience jsonb CHECK (audience IS NULL OR (jsonb_typeof(audience) = 'object' AND pg_column_size(audience) <= 32768)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, instagram_account_id, day),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE
);
-- The retention sweep.
CREATE INDEX instagram_insights_daily_day_idx ON instagram_insights_daily (day);

ALTER TABLE instagram_insights_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_insights_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_insights_daily FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON instagram_insights_daily FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON instagram_insights_daily TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON instagram_insights_daily TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON instagram_insights_daily FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
