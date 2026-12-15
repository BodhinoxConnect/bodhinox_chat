-- Worker memory in the heartbeat (v1.1-b). worker_heartbeats.memory_pct: the worker process's
-- memory use in percent (the larger of V8 heap / heap limit and resident size / container limit),
-- written by a second statement after each beat (src/lib/jobs/heartbeat.ts), so a worker running
-- before this migration still beats. Clamped to 0..999 in code; nullable, no default, no CHECK.
--   crm_ops_worker_memory_pct()  the highest value among beats newer than 90 s (NULL if none);
--                                read by the deep health check. bodhinox_platform, bodhinox_worker.
--
-- Additive: one nullable column (no rewrite) and one function. crm_ops_health() is unchanged.
SET LOCAL lock_timeout = '5s';

ALTER TABLE worker_heartbeats ADD COLUMN memory_pct smallint;

CREATE FUNCTION crm_ops_worker_memory_pct() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT max(h.memory_pct)::integer FROM worker_heartbeats h WHERE h.beat_at > now() - interval '90 seconds'
$$;
REVOKE ALL ON FUNCTION crm_ops_worker_memory_pct() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_ops_worker_memory_pct() TO bodhinox_platform, bodhinox_worker;
