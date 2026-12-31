-- Backlog 70 b: a campaign may also be paused because Meta dropped held messages of the whole business ('held_dropped').
-- Every reason from before stays. NOT VALID: no scan here, 20270423100200 validates it.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270423100100_campaign_held_pause_reason.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds held_dropped)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending',
    'held_dropped')) NOT VALID;

COMMIT;
