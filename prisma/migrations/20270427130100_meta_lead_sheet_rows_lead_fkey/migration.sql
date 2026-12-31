-- Backlog 55: a lead's sheet result goes with its lead. Alone in its file: it briefly blocks writes to meta_leads (locked
-- first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270427130100_meta_lead_sheet_rows_lead_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE meta_leads IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE meta_lead_sheet_rows ADD CONSTRAINT meta_lead_sheet_rows_lead_fkey FOREIGN KEY (account_id, lead_id)
  REFERENCES meta_leads(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270427130200
COMMIT;
