-- Backlog 75: a campaign pauses when one of its products is hidden or missing. Additive: a superset check, not validated here
--   (no scan); 20270410210300 validates it. If it aborts on lock_timeout:
--   prisma migrate resolve --rolled-back 20270410210200_campaign_products_unavailable.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds products_unavailable)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable')) NOT VALID;
COMMIT;
