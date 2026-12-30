-- Backlog 92, for every campaign: the header file it was made with, and a campaign that cannot send for a while.
--
-- broadcasts.header_media_url: the header file of the whole campaign (chosen, or the template's own at that time). Before, only
-- the queued job had it, so Resume sent the template's own. NULL = none, an A/B test (kept per version) or an older campaign.
-- broadcasts.waiting_reason also takes 'retry': a campaign with a time per person could not send and tries again then.
-- broadcasts.pause_reason also takes 'not_sending': it could not send for a day.
--
-- Additive: a nullable column (no rewrite). The checks are validated in 20270411041600. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411041500_campaign_header_and_retry.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN header_media_url text;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_header_media_url_check
  CHECK (header_media_url IS NULL OR length(header_media_url) <= 2048) NOT VALID;
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_waiting_reason_check; -- additive-exception: replaced at once below by a superset check (adds retry)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_waiting_reason_check
  CHECK (waiting_reason IS NULL OR waiting_reason IN ('daily_limit', 'local_time', 'retry')) NOT VALID;
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds not_sending)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending')) NOT VALID;

COMMIT;
