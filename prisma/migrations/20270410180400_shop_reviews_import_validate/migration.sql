-- Validates the check added NOT VALID in 20270410180100 (every row is source 'order' with an order; reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_reviews VALIDATE CONSTRAINT shop_reviews_source_check;
COMMIT;
