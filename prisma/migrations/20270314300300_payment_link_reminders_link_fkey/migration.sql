-- ie-f: a reminder belongs to its payment link and goes with it. Alone in its file: it briefly
-- blocks writes to payment_links (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270314300300_payment_link_reminders_link_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE payment_links IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE payment_link_reminders ADD CONSTRAINT payment_link_reminders_link_fkey FOREIGN KEY (account_id, payment_link_id)
  REFERENCES payment_links(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270314300400
COMMIT;
