-- Backlog 65: an ad made in Bodhinox may have a total budget (lifetime_budget_minor, minor units) with days and hours
-- (run_times: days 0 = Sunday, fromHour, toHour) instead of a daily one. Nothing changes for stored rows or while
-- AD_TOTAL_BUDGET_ENABLED is unset.
-- Safe with code from before: such a row has no daily budget (daily_budget_minor may be empty from here on) and is
-- never 'queued', the only status that code works on; it waits as 'queued_total'. The check below also refuses that
-- code's "re-check" (which sets 'queued') and its copy or A/B variant (which drops the total budget).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425120000_meta_ad_total_budget.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_drafts ADD COLUMN lifetime_budget_minor bigint;
ALTER TABLE meta_ad_drafts ADD COLUMN run_times jsonb;
ALTER TABLE meta_ad_drafts ALTER COLUMN daily_budget_minor DROP NOT NULL;
ALTER TABLE meta_ad_drafts DROP CONSTRAINT meta_ad_drafts_status_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE meta_ad_drafts ADD CONSTRAINT meta_ad_drafts_status_check
  CHECK (status IN ('queued','queued_total','created','failed','unknown','discarded')) NOT VALID;
ALTER TABLE meta_ad_drafts ADD CONSTRAINT meta_ad_drafts_budget_check CHECK (
  CASE WHEN lifetime_budget_minor IS NULL
    THEN daily_budget_minor IS NOT NULL AND run_times IS NULL AND status <> 'queued_total'
    ELSE daily_budget_minor IS NULL AND lifetime_budget_minor > 0 AND lifetime_budget_minor < 1000000000000000
      AND end_time IS NOT NULL AND status <> 'queued'
      AND (run_times IS NULL OR (jsonb_typeof(run_times) = 'object' AND pg_column_size(run_times) <= 512))
  END) NOT VALID;

COMMIT;
