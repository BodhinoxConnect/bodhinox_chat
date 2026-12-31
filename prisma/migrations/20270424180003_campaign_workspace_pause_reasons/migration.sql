-- S10b, S11: two more reasons a campaign can be paused for: marketing_off (the workspace switched marketing messages off) and
-- category_changed (Meta moved the campaign's template to another category). Superset of 20270411041500's check and of 'held_dropped' (backlog 70 b), NOT VALID
-- here (no table scan under this lock) and validated in the next migration.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270424180003_campaign_workspace_pause_reasons.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending',
    'held_dropped', 'marketing_off', 'category_changed')) NOT VALID;

COMMIT;
