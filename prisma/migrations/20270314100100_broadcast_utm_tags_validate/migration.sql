-- ie-b: validate the link tag checks of 20270314100000 (no write lock on broadcasts).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts
  VALIDATE CONSTRAINT broadcasts_utm_source_check,
  VALIDATE CONSTRAINT broadcasts_utm_medium_check,
  VALIDATE CONSTRAINT broadcasts_utm_campaign_check;
COMMIT;
