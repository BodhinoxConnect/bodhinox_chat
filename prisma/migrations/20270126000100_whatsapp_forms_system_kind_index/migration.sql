-- Date answer (V1 P3 row 11): at most one calendar form per workspace, number and kind, so two
-- "Set up calendar" calls that race still leave one form (the loser reads the winner's row).
-- Partial: forms people build have no system_kind. Built CONCURRENTLY, a single statement on
-- purpose. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index: drop it
-- (DROP INDEX CONCURRENTLY whatsapp_forms_system_kind_key) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270126000100_whatsapp_forms_system_kind_index) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY whatsapp_forms_system_kind_key ON whatsapp_forms (account_id, whatsapp_config_id, system_kind)
  WHERE system_kind IS NOT NULL;
