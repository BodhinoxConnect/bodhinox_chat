-- Backlog 179: the worker takes the workspace's next ticket number for a ticket that a flow opens.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270427100200_ticket_counters_worker, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE POLICY worker_number ON ticket_counters FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id()); -- additive-exception: one policy on a small table, short lock
GRANT SELECT, INSERT, UPDATE (next_number) ON ticket_counters TO bodhinox_worker;
COMMIT;
