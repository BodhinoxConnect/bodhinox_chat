-- ie-f: a pay-now offer belongs to its order and goes with it. Alone in its file: it briefly
-- blocks writes to orders (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270314300100_cod_prepaid_offers_order_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE orders IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE cod_prepaid_offers ADD CONSTRAINT cod_prepaid_offers_order_fkey FOREIGN KEY (account_id, order_id)
  REFERENCES orders(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270314300200
COMMIT;
