-- Backlog 62: whose Facebook login a connection is (Meta's app-scoped user id), so that the same user signing in again renews
-- the login instead of making a second one. Empty for stored rows; filled when a login is connected, cleared when it ends.
-- No grant for bodhinox_app: like the tokens, only the worker reads it. Nothing changes while META_ADS_MULTI_LOGIN_ENABLED is unset.
-- meta_ad_connections_one_live (one live login per workspace) stays on purpose: code from before connects with
-- ON CONFLICT (account_id) WHERE status <> 'disconnected', which PostgreSQL refuses without exactly this index (a narrower
-- one does not count). It is dropped by hand before the switch goes on: docs/deployment/railway.md, "Several Facebook logins".
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501100000_meta_ad_login_user.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_connections ADD COLUMN meta_user_id text;
ALTER TABLE meta_ad_connections ADD CONSTRAINT meta_ad_connections_user_check CHECK (meta_user_id ~ '^\d{1,32}$') NOT VALID;

COMMIT;
