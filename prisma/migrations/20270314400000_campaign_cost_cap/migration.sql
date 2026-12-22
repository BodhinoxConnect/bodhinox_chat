-- ie-e: an optional cost cap per campaign, in paise of Meta's list prices (an estimate; lib/broadcasts/cost-cap).
--   cost_cap_minor         the cap (Rs 1 to Rs 1 crore); NULL = no cap
--   cost_cap_hit           why the last cost pause happened; read only while pause_reason='cost_cap'
--   cost_unpriced_allowed  an admin chose to send people whose country has no price, uncounted
-- pause_reason gains 'cost_cap': superset of 20270215200000_campaign_awaiting_template's check. All three checks are
-- NOT VALID here (no table scan under this lock) and validated in 20270314400100. Rows carry these values only while CAMPAIGN_COST_CAP_ENABLED is on. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts
  ADD COLUMN cost_cap_minor bigint,
  ADD COLUMN cost_cap_hit text,
  ADD COLUMN cost_unpriced_allowed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT broadcasts_cost_cap_minor_check CHECK (cost_cap_minor IS NULL OR cost_cap_minor BETWEEN 100 AND 1000000000) NOT VALID,
  ADD CONSTRAINT broadcasts_cost_cap_hit_check CHECK (cost_cap_hit IS NULL OR cost_cap_hit IN ('campaign', 'month', 'unpriced')) NOT VALID;

ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds cost_cap)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap')) NOT VALID;

COMMIT;
