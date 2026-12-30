-- Backlog 335: reviews an admin imports from a file. Additive: every existing row is source 'order' and keeps its order.
--   source: 'order' (a buyer answered our request) or 'import'. Only an imported row has no order, and it never has a contact.
--   import_key: hash of the stored values, unique per workspace (20270410180300), so the same file twice adds nothing.
--   import_id: the file the row came with, to publish the rows of one file together.
-- The app role gets no general INSERT: the policy lets an admin add pending imported rows and nothing else.
-- 20270410180400 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410180100_shop_reviews_import.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_reviews
  ADD COLUMN source text NOT NULL DEFAULT 'order',
  ADD COLUMN import_key text,
  ADD COLUMN import_id uuid;
ALTER TABLE shop_reviews ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE shop_reviews ADD CONSTRAINT shop_reviews_source_check CHECK (CASE source
  WHEN 'order' THEN order_id IS NOT NULL AND import_key IS NULL AND import_id IS NULL
  WHEN 'import' THEN order_id IS NULL AND contact_id IS NULL AND import_id IS NOT NULL AND import_key IS NOT NULL
    AND char_length(import_key) BETWEEN 1 AND 100
  ELSE false END) NOT VALID;
-- additive-exception: a new INSERT policy; the app role has no INSERT on this table before, so no write of the running release is refused.
CREATE POLICY tenant_import ON shop_reviews FOR INSERT TO bodhinox_app
  WITH CHECK (account_id=app_account_id() AND app_write_allowed('admin') AND source='import' AND status='pending');
GRANT INSERT (account_id, product_id, rating, body, reviewer_initial, body_closed_at, created_at, source, import_key, import_id)
  ON shop_reviews TO bodhinox_app;
COMMIT;
