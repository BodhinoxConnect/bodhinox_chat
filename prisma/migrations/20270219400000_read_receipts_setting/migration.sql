-- v1.3-q (read receipts for WhatsApp customers, switch READ_RECEIPTS_ENABLED, off by default).
--
-- workspace_inbox_settings.send_read_receipts: while true, opening an unread WhatsApp chat or marking it as
--   read shows the customer blue ticks. Off for every workspace until an admin turns it on.
--
-- Additive: one column with a constant default (no table rewrite). The table's forced RLS policies and
-- table-level grants (members read, admins write, the worker reads) already cover the new column.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS send_read_receipts boolean NOT NULL DEFAULT false;

COMMIT;
