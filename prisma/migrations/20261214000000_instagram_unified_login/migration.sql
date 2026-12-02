-- Instagram API with Unified Login: a third way an Instagram account is connected.
--
--   connection_kind     gains 'unified': a Facebook Login for Business
--                       configuration on the Meta app; access_token_enc then
--                       holds the Business Integration System User token and
--                       calls go to graph.facebook.com/{ig_user_id}.
--   facebook_page_id    a unified row may name the linked Page (Meta's Page
--                       workaround configuration) or leave it NULL.
--   client_business_id  the client's business portfolio the system user
--                       belongs to (GET /me?fields=client_business_id).
--   config_id           the login configuration the account was connected with.
-- Neither new column is secret; both join the app role's column grant (the
-- token column stays hidden from it). RLS and the owner lookup (ig_user_id) are
-- unchanged. The two checks are replaced by supersets, NOT VALID here and
-- validated by 20261214000100_instagram_unified_login_validate (every existing
-- row passes: the old rules are a subset of the new ones). Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts ADD COLUMN client_business_id text;
ALTER TABLE instagram_accounts ADD COLUMN config_id text;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_unified_ids_check
  CHECK ((client_business_id IS NULL OR client_business_id ~ '^\d{1,32}$')
    AND (config_id IS NULL OR config_id ~ '^\d{1,32}$')) NOT VALID;

ALTER TABLE instagram_accounts DROP CONSTRAINT instagram_accounts_connection_kind_check; -- additive-exception: replaced below by a superset
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_connection_kind_check
  CHECK (connection_kind IN ('instagram_login','facebook_page','unified')) NOT VALID;

ALTER TABLE instagram_accounts DROP CONSTRAINT instagram_accounts_facebook_page_check; -- additive-exception: replaced below by a superset
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_facebook_page_check
  CHECK ((connection_kind = 'facebook_page' AND COALESCE(facebook_page_id ~ '^\d{1,32}$', false))
    OR (connection_kind = 'instagram_login' AND facebook_page_id IS NULL)
    OR (connection_kind = 'unified' AND (facebook_page_id IS NULL OR facebook_page_id ~ '^\d{1,32}$'))) NOT VALID;

GRANT SELECT (client_business_id, config_id) ON instagram_accounts TO bodhinox_app;
