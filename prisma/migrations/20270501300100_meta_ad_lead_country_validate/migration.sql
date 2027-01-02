-- Backlog 62: checks the stored rows against 20270501300000 (all empty). Reads only; blocks no writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_connections VALIDATE CONSTRAINT meta_ad_connections_lead_country_check;

COMMIT;
