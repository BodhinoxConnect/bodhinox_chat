-- Backlog 367: the team member who asked for an AI call; NULL for automatic work and for older rows. Historical audit identity, so no
-- foreign key: a removed member keeps no row from being read or deleted. account_id stays the tenancy boundary. Additive, no default.
-- The app role gets no grant on it (it reads ai_usage_log by column).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270426100000_ai_usage_log_requested_by.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log ADD COLUMN requested_by uuid;
COMMIT;
