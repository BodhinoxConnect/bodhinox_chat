-- v1.5-h: customer_payments accepts PayU payments: source 'payu' with a 'payu_<mihpayid>' provider id (stored with that
-- prefix so it can never collide with Razorpay's 'pay_' ids under UNIQUE(account_id, provider_payment_id)). Supersets of
-- the current checks, NOT VALID, validated in 20270301100100_payu_provider_validate. Brief ACCESS EXCLUSIVE lock,
-- lock_timeout 5 s. If it aborts: prisma migrate resolve --rolled-back 20270301100020_payu_customer_payments, then re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE customer_payments DROP CONSTRAINT customer_payments_source_check; -- additive-exception: re-added below as a superset that adds 'payu'
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_source_check CHECK (source IN ('razorpay','offline','payu')) NOT VALID;

ALTER TABLE customer_payments DROP CONSTRAINT customer_payments_provider_payment_id_check; -- additive-exception: re-added below as a superset that adds PayU ids
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_provider_payment_id_check CHECK (provider_payment_id IS NULL
  OR provider_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$' OR provider_payment_id ~ '^payu_[0-9]{1,30}$') NOT VALID;

-- The unnamed ((source = 'razorpay') = (provider_payment_id IS NOT NULL)) check of 20261107101000.
ALTER TABLE customer_payments DROP CONSTRAINT customer_payments_check1; -- additive-exception: replaced by customer_payments_gateway_id_check, which adds 'payu'
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_gateway_id_check
  CHECK ((source IN ('razorpay','payu')) = (provider_payment_id IS NOT NULL)) NOT VALID;

COMMIT;
