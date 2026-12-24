-- v1.4-r: one confirmed code covers the login phones an owner or admin sets for several members in the next minutes, on the
-- same session (src/lib/auth/member-phones.ts). Nullable without a default, so no rewrite; the brief lock is on auth_sessions.
-- Only the identity role writes it. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222100030_login_phones_confirmed.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_sessions ADD COLUMN login_phones_confirmed_at timestamptz;

COMMIT;
