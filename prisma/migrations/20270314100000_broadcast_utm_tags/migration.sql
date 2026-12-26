-- ie-b: link tags (utm_source, utm_medium, utm_campaign) for a campaign's tracked link, added to the
-- destination when someone clicks (src/lib/broadcasts/clicks.ts). Additive: three nullable columns, written
-- only while CAMPAIGN_LIST_TOOLS_ENABLED is on. Constraints are validated in 20270314100100.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts
  ADD COLUMN utm_source text,
  ADD COLUMN utm_medium text,
  ADD COLUMN utm_campaign text,
  ADD CONSTRAINT broadcasts_utm_source_check CHECK (utm_source IS NULL OR char_length(utm_source) BETWEEN 1 AND 100) NOT VALID,
  ADD CONSTRAINT broadcasts_utm_medium_check CHECK (utm_medium IS NULL OR char_length(utm_medium) BETWEEN 1 AND 100) NOT VALID,
  ADD CONSTRAINT broadcasts_utm_campaign_check CHECK (utm_campaign IS NULL OR char_length(utm_campaign) BETWEEN 1 AND 100) NOT VALID;
COMMIT;
