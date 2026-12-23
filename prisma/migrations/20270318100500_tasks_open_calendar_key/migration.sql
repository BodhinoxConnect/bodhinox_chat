-- v2.2-g: at most one open calendar_check task per appointment (openSystemTask's ON CONFLICT DO NOTHING).
CREATE UNIQUE INDEX CONCURRENTLY tasks_open_calendar_key ON tasks (account_id, appointment_id, kind) WHERE status = 'open' AND kind = 'calendar_check';
