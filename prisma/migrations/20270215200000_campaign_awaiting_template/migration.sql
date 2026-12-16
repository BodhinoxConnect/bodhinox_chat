-- v1.3-b: campaigns that send when Meta approves their template. Such a campaign is stored paused, with no
-- dispatch job, and one of two new pause reasons:
--   awaiting_template  its template is still in review; it starts by itself on approval (lib/broadcasts/awaiting-template)
--   template_changed   Meta changed the category or variables during review, so it can no longer be sent as set up
-- awaiting_template_category is the template's category at creation (compared at release); awaiting_header_media_url
-- is the header media its first dispatch job will carry. Both are cleared on release.
-- Superset of 20270128150000_campaign_pause_token_invalid's check, NOT VALID here and validated in 20270215200100.
-- Rows with these values are written only while TEMPLATE_APPROVAL_AUTOSEND_ENABLED is on. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts
  ADD COLUMN awaiting_template_category text,
  ADD COLUMN awaiting_header_media_url text
    CONSTRAINT broadcasts_awaiting_header_media_url_check
    CHECK (awaiting_header_media_url IS NULL OR length(awaiting_header_media_url) <= 2048);

ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds awaiting_template, template_changed)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed')) NOT VALID;

COMMIT;
