-- Backlog 313 a: a version is one of the same campaign (three-column key, as on broadcast_recipients). Alone in its file: it briefly
-- locks broadcast_variants. Validated in 20270411053300.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411053200_click_places_version_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_click_places ADD CONSTRAINT broadcast_click_places_variant_fkey
  FOREIGN KEY (account_id, broadcast_id, variant_id) REFERENCES broadcast_variants(account_id, broadcast_id, id)
  ON DELETE CASCADE NOT VALID;
COMMIT;
