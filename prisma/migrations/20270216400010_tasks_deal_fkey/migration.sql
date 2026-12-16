-- v1.3-h: tasks.deal_id points at a deal of the same workspace. Alone in its file: it briefly blocks writes to deals, and
-- one transaction must never hold locks on two of these busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks ADD CONSTRAINT tasks_deal_fkey FOREIGN KEY (account_id, deal_id)
  REFERENCES deals(account_id, id) ON DELETE SET NULL (deal_id) NOT VALID;

COMMIT;
