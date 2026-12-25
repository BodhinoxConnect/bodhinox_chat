-- v3.1-b (audience tools, off by default): whether a list made by freezing a large segment is still being filled.
--   'pending' = the audience.freeze_segment job has not copied the people in yet
--   'failed'  = the copy could not finish (the list stays empty)
--   NULL      = an ordinary, ready list (every list made before, and every list while AUDIENCE_TOOLS_ENABLED is off)
-- Additive; the table's row-level security and grants already cover the column.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contact_lists
  ADD COLUMN freeze_state text,
  ADD CONSTRAINT contact_lists_freeze_state_check CHECK (freeze_state IS NULL OR freeze_state IN ('pending','failed')) NOT VALID;
COMMIT;
