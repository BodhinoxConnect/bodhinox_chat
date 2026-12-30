-- Backlog 95: a campaign pauses when Meta refuses its template because of a maximum price. Additive: a superset check, not
--   validated here (no scan); 20270411010100 validates it. If it aborts on lock_timeout:
--   prisma migrate resolve --rolled-back 20270411010000_campaign_max_price.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds max_price)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price')) NOT VALID;
COMMIT;
