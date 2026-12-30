-- Backlog 70 b: campaign messages Meta holds to check the reactions, and the pause when Meta drops them for the whole business.
--
-- broadcast_recipients.held_at: since when Meta holds this person's message. NULL = not held. Written only while
-- CAMPAIGN_HELD_ENABLED is on; the next report of Meta empties it.
-- broadcasts.pause_reason also takes 'held_dropped'.
--
-- Additive: a nullable column without a default (no rewrite). The check is validated in 20270411093100, the index is
-- 20270411093200. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411093000_campaign_held_messages.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN held_at timestamptz;
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds held_dropped)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending',
    'held_dropped')) NOT VALID;

COMMIT;
