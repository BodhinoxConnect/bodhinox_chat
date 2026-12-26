-- Phone push, part 2 (switch PHONE_PUSH_SEND_ENABLED, off by default): when the phones' alert for an entry was taken to
-- be sent. The phone job sets it before it calls Firebase, so a job that runs again never sends an entry twice.
-- sent_at stays the browsers' own claim.
--
-- Additive: one nullable column, no rewrite. The table's forced row rules and the worker's table-level grants cover it.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411150001_phone_push_claim, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_push_queue ADD COLUMN phone_claimed_at timestamptz;
COMMIT;
