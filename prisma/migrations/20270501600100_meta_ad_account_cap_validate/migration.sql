-- Backlog 62: checks the stored rows against 20270501600000 (all empty). Reads only; blocks no writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_accounts VALIDATE CONSTRAINT meta_ad_accounts_cap_check;

COMMIT;
