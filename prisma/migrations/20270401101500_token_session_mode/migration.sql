-- How a session was started: 'token' for the phone app's token-login, NULL for the website and for every session from
-- before this. Read only by src/lib/auth/session-lifetime.ts; used only while TOKEN_SESSION_SLIDING_ENABLED is "true".
-- Nullable without a default, so no table rewrite; the brief lock is on auth_sessions.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270401101500_token_session_mode, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE auth_sessions ADD COLUMN client_mode text;
COMMIT;
