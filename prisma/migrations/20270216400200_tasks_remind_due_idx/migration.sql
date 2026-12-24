-- v1.3-h: the worker's search for due task reminders.
CREATE INDEX CONCURRENTLY tasks_remind_due_idx ON tasks (remind_at) WHERE status = 'open' AND reminded_at IS NULL AND remind_at IS NOT NULL;
