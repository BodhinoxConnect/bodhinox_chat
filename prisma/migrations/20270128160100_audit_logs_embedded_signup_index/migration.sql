-- The platform console's Embedded Signup log and weekly onboarding counter
-- (20270128160000_platform_whatsapp_operator_console) read only the two
-- whatsapp_number.embedded_signup_* actions; this small partial index keeps
-- them from scanning all of audit_logs. Built CONCURRENTLY: audit_logs is
-- append-only and written by many requests, and a plain CREATE INDEX would
-- block those inserts for the whole build.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- audit_logs_embedded_signup_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270128160100_audit_logs_embedded_signup_index)
-- before re-running.
CREATE INDEX CONCURRENTLY audit_logs_embedded_signup_idx ON audit_logs (created_at DESC, id DESC)
  WHERE action IN ('whatsapp_number.embedded_signup_connected', 'whatsapp_number.embedded_signup_failed');
