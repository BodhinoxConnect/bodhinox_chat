-- v1.5-h: validate the checks 20270301100000_payu_provider added NOT VALID (every existing row already
-- satisfies them; VALIDATE takes only a SHARE UPDATE EXCLUSIVE lock).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE payment_providers VALIDATE CONSTRAINT payment_providers_merchant_id_check;
ALTER TABLE payment_providers VALIDATE CONSTRAINT payment_providers_client_id_check;
ALTER TABLE payment_providers VALIDATE CONSTRAINT payment_providers_client_secret_enc_check;
ALTER TABLE payment_providers VALIDATE CONSTRAINT payment_providers_payu_fields_check;
ALTER TABLE payment_providers VALIDATE CONSTRAINT payment_providers_provider_check;
ALTER TABLE payment_links VALIDATE CONSTRAINT payment_links_provider_check;
ALTER TABLE customer_payments VALIDATE CONSTRAINT customer_payments_source_check;
ALTER TABLE customer_payments VALIDATE CONSTRAINT customer_payments_provider_payment_id_check;
ALTER TABLE customer_payments VALIDATE CONSTRAINT customer_payments_gateway_id_check;
COMMIT;
