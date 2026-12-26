-- ca2-b: the AI call a task was made in; null for every other task. For an unknown caller it is staff's only way to the number, and the
-- only tie by which an erasure finds their words in the task: such a task goes with its call. When staff delete one call, delete-call.ts
-- first unties the task of a known caller, which stays.
-- Two brief locks, no scan (NOT VALID; every row is null); 20270411211900 validates without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211700_task_voice_call.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks ADD COLUMN voice_call_id uuid;
ALTER TABLE tasks ADD CONSTRAINT tasks_voice_call_fkey
  FOREIGN KEY (account_id, voice_call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE NOT VALID;
GRANT UPDATE (voice_call_id) ON tasks TO bodhinox_worker;
COMMIT;
