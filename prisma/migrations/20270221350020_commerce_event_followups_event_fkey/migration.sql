-- v1.4-c: a reminder row goes with its store event. Alone in its file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221350020_commerce_event_followups_event_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE commerce_events IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE commerce_event_followups ADD CONSTRAINT commerce_event_followups_event_fkey FOREIGN KEY (account_id, event_id)
  REFERENCES commerce_events(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270221350100_commerce_followups_validate

COMMIT;
