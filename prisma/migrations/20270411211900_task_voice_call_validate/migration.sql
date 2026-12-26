-- ca2-b: validates the key added NOT VALID in 20270411211700. Reads tasks without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211900_task_voice_call_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_voice_call_fkey;
COMMIT;
