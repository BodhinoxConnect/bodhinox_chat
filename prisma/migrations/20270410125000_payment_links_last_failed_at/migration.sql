-- Backlog 348: when a customer's payment attempt on this link was confirmed as failed (payment.failed, behind
-- PAYMENT_EVENT_TRIGGERS_ENABLED). Set once, by the delayed check in src/lib/payments/payment-failed.ts, so a link gives at
-- most one event. Not payment_links.status='failed', which means the link itself could not be created.
-- Written by the worker only: the table's grants and policies already give the app role no UPDATE. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE payment_links ADD COLUMN last_failed_at timestamptz;
COMMIT;
