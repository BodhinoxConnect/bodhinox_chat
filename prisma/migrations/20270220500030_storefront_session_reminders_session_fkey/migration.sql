-- v1.4-a: a reminder row goes with its shop session. Alone in its file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270220500030_storefront_session_reminders_session_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE storefront_sessions IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE storefront_session_reminders ADD CONSTRAINT storefront_session_reminders_session_fkey FOREIGN KEY (account_id, session_id)
  REFERENCES storefront_sessions(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270220500100

COMMIT;
