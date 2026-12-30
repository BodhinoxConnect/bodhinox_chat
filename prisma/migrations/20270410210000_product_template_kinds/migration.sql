-- Backlog 75: three more template kinds: one product, several products, the full catalogue. Additive: a superset check, not
--   validated here (no scan); 20270410210100 validates it. One busy table per transaction. If it aborts on lock_timeout:
--   prisma migrate resolve --rolled-back 20270410210000_product_template_kinds.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_templates DROP CONSTRAINT message_templates_template_kind_check; -- additive-exception: replaced at once below by a superset check (adds product, product_list, catalog)
ALTER TABLE message_templates ADD CONSTRAINT message_templates_template_kind_check
  CHECK (template_kind IN ('standard', 'carousel', 'authentication', 'limited_time_offer', 'product', 'product_list', 'catalog')) NOT VALID;
COMMIT;
