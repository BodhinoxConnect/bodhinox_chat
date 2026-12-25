-- ie-e: validates the check 20270314400200 added NOT VALID (a lighter lock, so sends and status webhooks go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_recipients VALIDATE CONSTRAINT broadcast_recipients_cost_claimed_minor_check;
COMMIT;
