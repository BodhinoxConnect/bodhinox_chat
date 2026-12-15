-- P3 row 10a (Rules into Flows): a flow run is a 'chat' run (every run so far: it may wait for the
-- customer, one active per conversation) or an 'event' run, started by a contact event
-- (src/lib/flows/contact-event-start.ts) that only sends and ends and runs alongside a chat run.
-- start_key is an event run's start identity (`event:<kind>:<contact>:<30 s bucket>:<flow>` or
-- `date:<contact>:<YYYY-MM-DD>`); a unique index on it (20270127100500) makes a retried or
-- duplicated start find the run it started instead of starting another.
--
-- ADD COLUMN with a constant default is a catalogue change (no rewrite); the check is added NOT VALID
-- and validated in 20270127100300. Additive: existing rows are 'chat' with no start key.
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_runs ADD COLUMN run_kind text NOT NULL DEFAULT 'chat';
ALTER TABLE flow_runs ADD COLUMN start_key text;
ALTER TABLE flow_runs ADD CONSTRAINT flow_runs_run_kind_check
  CHECK (run_kind IN ('chat', 'event') AND (start_key IS NULL OR char_length(start_key) <= 200)) NOT VALID;
