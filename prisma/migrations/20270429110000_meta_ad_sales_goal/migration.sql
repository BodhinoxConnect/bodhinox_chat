-- Backlog 56: a website ad made in Bodhinox may aim at sales: a pixel of the ad account (sales_pixel_id) and the event
-- Meta looks for (sales_event). Nothing changes for stored rows or while AD_SALES_GOAL_ENABLED is unset.
-- Safe with code from before: such a row waits as 'queued_sales', a status that code never works on, so it cannot send
-- it as an ad for visits. Its kind is 'website_sales', which that code copies along: the check below then refuses its
-- "re-check", copy and A/B variant, which all write 'queued' or 'queued_total' and know nothing of the pixel.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270429110000_meta_ad_sales_goal.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_drafts ADD COLUMN sales_pixel_id text;
ALTER TABLE meta_ad_drafts ADD COLUMN sales_event text;
ALTER TABLE meta_ad_drafts DROP CONSTRAINT meta_ad_drafts_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE meta_ad_drafts ADD CONSTRAINT meta_ad_drafts_kind_check
  CHECK (kind IN ('whatsapp','instagram_direct','lead_form','website','messenger','website_sales')) NOT VALID;
ALTER TABLE meta_ad_drafts DROP CONSTRAINT meta_ad_drafts_status_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE meta_ad_drafts ADD CONSTRAINT meta_ad_drafts_status_check
  CHECK (status IN ('queued','queued_total','queued_sales','created','failed','unknown','discarded')) NOT VALID;
ALTER TABLE meta_ad_drafts ADD CONSTRAINT meta_ad_drafts_sales_check CHECK (
  CASE WHEN kind = 'website_sales'
    THEN sales_pixel_id IS NOT NULL AND sales_pixel_id ~ '^\d{1,32}$' AND sales_event IS NOT NULL AND sales_event ~ '^[A-Z_]{2,40}$'
      AND link_url IS NOT NULL AND status NOT IN ('queued','queued_total')
    ELSE sales_pixel_id IS NULL AND sales_event IS NULL AND status <> 'queued_sales'
  END) NOT VALID;

COMMIT;
