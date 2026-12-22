-- v3.0-c (away reply as a note, switch WORKING_HOURS_V2_ENABLED, off by default).
--
-- workspace_inbox_settings.away_reply_mode: what happens when a customer writes outside working hours.
--   'customer' (the default, today's behaviour) sends the away text to the customer; 'note' writes it as a
--   private note in the chat and sends nothing. Read only while the switch is on.
--
-- Additive: one column with a constant default (no table rewrite). The table's forced RLS policies and
-- table-level grants (members read, admins write, the worker reads) already cover the new column, so no
-- grant or policy changes. The check is validated in 20270319200200_away_reply_mode_validate.
-- If the table is busy this fails with nothing applied: run
--   prisma migrate resolve --rolled-back 20270319200100_away_reply_mode
-- and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS away_reply_mode text NOT NULL DEFAULT 'customer';
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_away_reply_mode_check
  CHECK (away_reply_mode IN ('customer','note')) NOT VALID;

COMMIT;
