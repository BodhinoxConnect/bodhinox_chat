-- ca2-b: tasks of a call, for the delete of a call, retention and erasure. If it fails: DROP INDEX CONCURRENTLY IF EXISTS tasks_voice_call_idx;
-- then prisma migrate resolve --rolled-back 20270411211800_task_voice_call_idx.
CREATE INDEX CONCURRENTLY tasks_voice_call_idx ON tasks (account_id, voice_call_id) WHERE voice_call_id IS NOT NULL;
