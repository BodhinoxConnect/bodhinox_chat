-- Backlog 179: the worker writes the 'created' row of a ticket that a flow opens. The history stays append-only.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270427100100_ticket_events_worker_insert, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE POLICY worker_insert ON ticket_events FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id()); -- additive-exception: one policy on a small table, short lock
GRANT INSERT (ticket_id, actor_id, kind, from_value, to_value) ON ticket_events TO bodhinox_worker;
COMMIT;
