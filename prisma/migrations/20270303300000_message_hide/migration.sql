-- v2.4-j (hide a message from the team, "delete for me", switch HIDE_MESSAGE_ENABLED, off by default). Both columns
-- are written only by src/lib/inbox/message-hide.ts. Agents and viewers never read a row with hidden_at set
-- (src/lib/repositories/query.ts scope); owners, admins, compliance exports and the worker still do.
--
-- hidden_at: when the message was hidden from the team.
-- hidden_by: the member who hid it (historical identity, like user_id; no foreign key, so no lock on auth_users).
--
-- Additive: two nullable columns without a default (no table rewrite). The table's forced RLS policies and
-- table-level grants already cover them. The check is NOT VALID here and validated in the next migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN hidden_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN hidden_by UUID;
ALTER TABLE messages ADD CONSTRAINT messages_hidden_pair_check
  CHECK ((hidden_at IS NULL) = (hidden_by IS NULL)) NOT VALID;
COMMIT;
