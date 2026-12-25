-- v2.2-g: validates the check added NOT VALID in 20270318100300 (reads the table, writes do not wait).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270318100400_tasks_kind_calendar_check_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_kind_check;
COMMIT;
