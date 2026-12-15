-- v2.1-a: partial index for customer_payments.whatsapp_pay_request_id (20270202110000_whatsapp_pay),
-- read by v2.1-b's settlement. Built CONCURRENTLY so customer_payments writes never wait on it.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- customer_payments_wa_pay_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270202110200_customer_payments_wa_pay_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY customer_payments_wa_pay_idx ON customer_payments (account_id, whatsapp_pay_request_id)
  WHERE whatsapp_pay_request_id IS NOT NULL;
