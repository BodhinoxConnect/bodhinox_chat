-- v1.3-i: the close date a deal_closing task is for.
-- tasks.closing_date: on a deal_closing task, the close date it is for. Not due_at, which members may change: the unique
--   index in 20270218200200 is on this date, so moving the due day never makes a second task. Written by the worker only.
-- The worker may cancel such a task when its deal closed, moved to another date or was deleted, and then clears its
--   closing_date, which frees the unique key for a deal that is reopened or moved back.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270218200010_tasks_closing_date.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks ADD COLUMN closing_date date;

GRANT UPDATE (status, updated_at, closing_date) ON tasks TO bodhinox_worker;

COMMIT;
