-- v2.4-e1: validate the link check re-added NOT VALID in 20270303100000_link_page_v2. Every existing row holds at most 12
-- links (the old check), so it passes. VALIDATE lets row writes through.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_link_page VALIDATE CONSTRAINT shop_link_page_links_check;

COMMIT;
