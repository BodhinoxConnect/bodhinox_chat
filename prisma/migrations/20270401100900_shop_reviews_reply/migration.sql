-- Store: the shop's public answer to a review. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_reviews
  ADD COLUMN reply text,
  ADD COLUMN replied_at timestamptz;
ALTER TABLE shop_reviews ADD CONSTRAINT shop_reviews_reply_check
  CHECK (reply IS NULL OR (char_length(btrim(reply)) BETWEEN 1 AND 1000 AND replied_at IS NOT NULL)) NOT VALID;
GRANT UPDATE (reply, replied_at) ON shop_reviews TO bodhinox_app;
COMMIT;
