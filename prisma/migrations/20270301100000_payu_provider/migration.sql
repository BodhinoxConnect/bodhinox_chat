-- v1.5-h: PayU as a second payment-link provider (behind PAYU_ENABLED, off by default).
-- payment_providers gets PayU's extra credentials: the merchant id (MID), the OAuth client id and the
-- encrypted OAuth client secret, plus is_default (one default provider per workspace, partial unique index).
-- key_id holds the PayU merchant key (public) and key_secret_enc the encrypted salt, so the existing
-- payment_links_stamp_key trigger stamps the merchant key into payment_links.provider_key_id unchanged.
-- The app role may read merchant_id, client_id and is_default only; client_secret_enc stays worker-only.
-- payment_links (20270301100010) and customer_payments (20270301100020) get their checks in their own
-- migrations (one existing table per migration). The checks are re-added as supersets of the current ones
-- (NOT VALID, validated in 20270301100100_payu_provider_validate). Each swap takes a brief ACCESS EXCLUSIVE
-- lock (lock_timeout 5 s).
-- If it aborts: prisma migrate resolve --rolled-back 20270301100000_payu_provider, then re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE payment_providers
  ADD COLUMN merchant_id text,
  ADD COLUMN client_id text,
  ADD COLUMN client_secret_enc text,
  ADD COLUMN is_default boolean NOT NULL DEFAULT false;

ALTER TABLE payment_providers ADD CONSTRAINT payment_providers_merchant_id_check
  CHECK (merchant_id IS NULL OR merchant_id ~ '^[0-9]{1,20}$') NOT VALID;
ALTER TABLE payment_providers ADD CONSTRAINT payment_providers_client_id_check
  CHECK (client_id IS NULL OR char_length(client_id) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE payment_providers ADD CONSTRAINT payment_providers_client_secret_enc_check
  CHECK (client_secret_enc IS NULL OR char_length(client_secret_enc) <= 4096) NOT VALID;
ALTER TABLE payment_providers ADD CONSTRAINT payment_providers_payu_fields_check
  CHECK (provider <> 'payu' OR (merchant_id IS NOT NULL AND client_id IS NOT NULL AND client_secret_enc IS NOT NULL)) NOT VALID;

ALTER TABLE payment_providers DROP CONSTRAINT payment_providers_provider_check; -- additive-exception: re-added below as a superset that adds 'payu'
ALTER TABLE payment_providers ADD CONSTRAINT payment_providers_provider_check CHECK (provider IN ('razorpay','payu')) NOT VALID;

CREATE UNIQUE INDEX payment_providers_default_key ON payment_providers (account_id) WHERE is_default; -- additive-exception: a few rows per workspace, the build is instant

GRANT SELECT (merchant_id, client_id, is_default) ON payment_providers TO bodhinox_app;

COMMIT;
