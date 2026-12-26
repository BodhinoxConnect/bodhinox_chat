-- Backlog 335: one imported review per workspace and key, so the same file twice, or two uploads at once, add nothing twice.
--
-- Built CONCURRENTLY; a single statement on purpose. If a deploy is interrupted mid-build, drop the INVALID index
-- (DROP INDEX CONCURRENTLY shop_reviews_import_key_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270410180300_shop_reviews_import_key_idx) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY shop_reviews_import_key_idx ON shop_reviews (account_id, import_key) WHERE import_key IS NOT NULL;
