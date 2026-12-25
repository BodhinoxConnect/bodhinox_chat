-- v2.4-i: several wordings of one DM (DM_VARIATIONS_ENABLED, default off).
-- dispatchOnce records which wording (0-4) a send_message or ig_private_reply step chose, so a retry of
-- the same intent (a rejected send claimed again, or a needs-review "send again") sends the same text.
-- Null for every other send. Nullable, no default: a catalogue-only change on the hot outbound_intents
-- table, alone in its file, with a brief lock bounded by lock_timeout. The check is added NOT VALID and
-- validated in the next migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE outbound_intents ADD COLUMN variant_index smallint;
ALTER TABLE outbound_intents ADD CONSTRAINT outbound_intents_variant_index_check
  CHECK (variant_index IS NULL OR variant_index BETWEEN 0 AND 4) NOT VALID;

COMMIT;
