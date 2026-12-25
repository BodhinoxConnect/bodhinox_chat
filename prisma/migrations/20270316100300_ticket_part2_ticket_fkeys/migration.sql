-- v2.2-e: values and notices belong to a ticket of the same workspace and go with it (also when the customer is erased).
-- Alone in its file: it briefly blocks writes to tickets (locked first), and one transaction must never hold locks on two
-- tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270316100300_ticket_part2_ticket_fkeys, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE tickets IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ticket_field_values ADD CONSTRAINT ticket_field_values_ticket_fkey FOREIGN KEY (account_id, ticket_id)
  REFERENCES tickets(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270316100400
ALTER TABLE ticket_customer_notices ADD CONSTRAINT ticket_customer_notices_ticket_fkey FOREIGN KEY (account_id, ticket_id)
  REFERENCES tickets(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270316100400
COMMIT;
