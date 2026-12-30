-- Backlog 333: a link points to a variant of the same workspace. Products are archived, never deleted, so this cascade only runs when a
-- whole workspace is deleted.
-- Alone in its file: it briefly locks shop_variants. Validated in 20270410200500.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270410200300_shop_variant_sources_variant_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_variant_sources ADD CONSTRAINT shop_variant_sources_variant_fkey
  FOREIGN KEY (account_id, variant_id) REFERENCES shop_variants (account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
