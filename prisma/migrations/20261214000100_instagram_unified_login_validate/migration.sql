-- Instagram API with Unified Login: validate the checks that
-- 20261214000000_instagram_unified_login added NOT VALID. VALIDATE CONSTRAINT
-- holds SHARE UPDATE EXCLUSIVE, so reads and writes continue during the scan.
-- Every existing row passes: the new columns are NULL and the kind rules are
-- supersets of the old ones. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_unified_ids_check;
ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_connection_kind_check;
ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_facebook_page_check;
