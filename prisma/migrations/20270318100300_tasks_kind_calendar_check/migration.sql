-- v2.2-g: tasks gain the worker-only kind 'calendar_check' (Google Calendar could not be read when a booking was made).
-- Every earlier kind stays allowed.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270318100300_tasks_kind_calendar_check, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks DROP CONSTRAINT tasks_kind_check; -- additive-exception: replaced in the next statement by a superset check
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check
  CHECK (kind IN ('next_step','rebook','manual','meeting_sync','meeting_outcome','deal_closing','calendar_check')) NOT VALID; -- validated in 20270318100400
COMMIT;
