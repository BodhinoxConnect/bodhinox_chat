-- Validates the check added NOT VALID in 20270401100xxx (every existing row holds the empty value, so this only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_reviews VALIDATE CONSTRAINT shop_reviews_reply_check;
COMMIT;
