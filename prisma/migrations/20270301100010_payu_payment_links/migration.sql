-- v1.5-h: payment_links.provider accepts 'payu' (superset of the current check; NOT VALID, validated in
-- 20270301100100_payu_provider_validate). Brief ACCESS EXCLUSIVE lock, lock_timeout 5 s. If it aborts:
-- prisma migrate resolve --rolled-back 20270301100010_payu_payment_links, then re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE payment_links DROP CONSTRAINT payment_links_provider_check; -- additive-exception: re-added below as a superset that adds 'payu'
ALTER TABLE payment_links ADD CONSTRAINT payment_links_provider_check CHECK (provider IN ('razorpay','payu')) NOT VALID;

COMMIT;
