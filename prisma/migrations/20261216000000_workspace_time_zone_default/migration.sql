SET LOCAL lock_timeout = '5s';

-- Workspace time zone: India time (Asia/Kolkata) by default. Additive; no new column.
-- workspace_inbox_settings.timezone stays the one workspace time zone (Settings > Workspace, also shown
-- in Settings > Inbox > Working hours); every module reads it through workspaceTimezone() in code, which
-- now also falls back to Asia/Kolkata for a workspace without a row.
--
-- Existing workspaces whose zone is still UTC, by having no settings row or a row on 'UTC':
--   * untouched (no working hours, no AI agent with reply hours, no scheduled report): move to India
--     time. A row on 'UTC' is updated here; a workspace without a row moves through the code default.
--   * configured (any of those three, whose saved times are read in the workspace zone): stay on UTC,
--     so saved hours keep their meaning exactly. One without a row gets a row on 'UTC' (every other
--     column takes the value code already used for a missing row).
-- A workspace on any zone other than 'UTC' is unchanged.
-- Daily analytics rows of the moved workspaces were bucketed by UTC days. They are derived data: deleting
-- them makes the dashboards compute those days live in India days (as they do for any day not rolled yet),
-- and the nightly rollup re-rolls recent days. No customer data is touched.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20261216000000_workspace_time_zone_default.

ALTER TABLE workspace_inbox_settings ALTER COLUMN timezone SET DEFAULT 'Asia/Kolkata';

-- One statement: every step below sees the same snapshot of which workspaces were on UTC.
WITH utc AS (
  SELECT a.id AS account_id, (s.account_id IS NOT NULL) AS has_row,
    (
      EXISTS (
        SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(s.working_hours) = 'object' THEN s.working_hours ELSE '{}'::jsonb END) AS d(day, ranges)
        WHERE jsonb_typeof(d.ranges) = 'array' AND jsonb_array_length(d.ranges) > 0)
      OR EXISTS (SELECT 1 FROM ai_agents g WHERE g.account_id = a.id AND g.hours_mode <> 'always')
      OR EXISTS (SELECT 1 FROM report_schedules r WHERE r.account_id = a.id)
    ) AS configured
  FROM accounts a
  LEFT JOIN workspace_inbox_settings s ON s.account_id = a.id
  WHERE s.account_id IS NULL OR s.timezone = 'UTC'
),
kept AS (
  INSERT INTO workspace_inbox_settings (account_id, timezone)
  SELECT account_id, 'UTC' FROM utc WHERE configured AND NOT has_row
  ON CONFLICT (account_id) DO NOTHING
  RETURNING account_id
),
daily AS (
  DELETE FROM analytics_daily WHERE account_id IN (SELECT account_id FROM utc WHERE NOT configured) RETURNING account_id
),
ai_daily AS (
  DELETE FROM analytics_daily_ai_usage WHERE account_id IN (SELECT account_id FROM utc WHERE NOT configured) RETURNING account_id
)
UPDATE workspace_inbox_settings SET timezone = 'Asia/Kolkata'
  WHERE timezone = 'UTC' AND account_id IN (SELECT account_id FROM utc WHERE NOT configured);
