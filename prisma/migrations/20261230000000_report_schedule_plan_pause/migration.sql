-- Scheduled reports on a plan without advanced_reports (docs/billing-limits.md, "Features"):
-- the worker pauses a due schedule with pause_reason 'plan' instead of sending it
-- (src/lib/analytics/report-schedules.ts runOneDueSchedule). The pause_reason check is
-- widened to allow 'plan'. NOT VALID: every existing row already satisfies the wider list,
-- and new or updated rows are checked at once.
SET LOCAL lock_timeout = '5s';

ALTER TABLE report_schedules DROP CONSTRAINT report_schedules_pause_reason_check; -- additive-exception: widened below to also allow 'plan'
ALTER TABLE report_schedules ADD CONSTRAINT report_schedules_pause_reason_check
  CHECK (pause_reason IN ('manual','creator_lost_access','no_recipients','plan')) NOT VALID;
