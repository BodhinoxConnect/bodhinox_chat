-- P3 row 10a: an event run's start key is unique per workspace and flow, so a retried or duplicated
-- contact-event or date start finds the run it started (the 30-second throttle and the date dedupe
-- rest on it: src/lib/flows/contact-event-start.ts). Only event runs with a key are indexed.
--
-- Built CONCURRENTLY (flow_runs is written on every matching inbound message); a single statement on
-- purpose. If a deploy is interrupted mid-build, drop the INVALID index
-- (DROP INDEX CONCURRENTLY flow_runs_event_start_key_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270127100500_flow_runs_event_start_key_index) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY flow_runs_event_start_key_idx
  ON flow_runs (account_id, flow_id, start_key)
  WHERE run_kind = 'event' AND start_key IS NOT NULL;
