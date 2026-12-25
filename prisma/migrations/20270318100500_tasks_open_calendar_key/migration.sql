-- v2.2-g: at most one open calendar_check task per appointment (openSystemTask's ON CONFLICT DO NOTHING).
-- If this fails, an invalid index is left behind: DROP INDEX CONCURRENTLY IF EXISTS tasks_open_calendar_key,
-- then prisma migrate resolve --rolled-back 20270318100500_tasks_open_calendar_key, then deploy again.
CREATE UNIQUE INDEX CONCURRENTLY tasks_open_calendar_key ON tasks (account_id, appointment_id, kind) WHERE status = 'open' AND kind = 'calendar_check';
