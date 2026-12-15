-- Slow-query tracking (v1.1-b): the slowest database statements, as shapes and counts.
--
-- ops_slow_queries: one row per (database role, statement shape). The shape is the statement with
-- every literal, number and $n placeholder replaced by ? (src/lib/ops/slow-queries.ts normalizeSql),
-- at most 240 characters: never a parameter, value, customer content or account id. The app, auth
-- and worker processes count statements slower than SLOW_QUERY_MS in memory and send them here once
-- a minute (at most 50 rows per call). Retention lives in the write function: rows unseen for 14
-- days are removed when a new key arrives, and at 300 rows a new key replaces the row seen least
-- recently (ties: the least total time), so no retention job is needed. Platform-only: FORCE RLS with an owner policy and
-- no table grants (same as whatsapp_unroutable_webhooks).
--   crm_ops_record_slow_queries(jsonb)  the write; bodhinox_app, bodhinox_auth, bodhinox_worker.
--   crm_platform_slow_queries()         the console's read (Platform Health); bodhinox_platform only.
--
-- Additive: one new empty table and two functions.
SET LOCAL lock_timeout = '5s';

CREATE TABLE ops_slow_queries (
  fingerprint text PRIMARY KEY CHECK (fingerprint ~ '^[0-9a-f]{16}$'),
  db_role text NOT NULL CHECK (db_role IN ('app', 'auth', 'worker', 'platform')),
  shape text NOT NULL CHECK (char_length(shape) BETWEEN 1 AND 240),
  hits bigint NOT NULL DEFAULT 1 CHECK (hits > 0),
  total_ms bigint NOT NULL CHECK (total_ms >= 0),
  max_ms integer NOT NULL CHECK (max_ms >= 0),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_slow_queries_last_seen_idx ON ops_slow_queries (last_seen_at DESC);
ALTER TABLE ops_slow_queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops_slow_queries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ops_slow_queries FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY ops_slow_queries_owner ON ops_slow_queries FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Adds one batch of counts. p_rows: a JSON array of {fingerprint, db_role, shape, hits, total_ms,
-- max_ms}; only the first 50 elements are read, anything malformed is skipped, numbers are
-- clamped. Rows are written in fingerprint order, so two processes flushing overlapping batches
-- lock rows in the same order and cannot deadlock on them; an eviction skips a row another call
-- holds (SKIP LOCKED) instead of waiting for it. Returns the number of rows stored.
CREATE FUNCTION crm_ops_record_slow_queries(p_rows jsonb) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  v_item jsonb;
  v_fingerprint text;
  v_role text;
  v_shape text;
  v_hits bigint;
  v_total bigint;
  v_max integer;
  v_pruned boolean := false;
  v_stored integer := 0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN RETURN 0; END IF;
  FOR v_item IN SELECT f.value FROM (
      SELECT e.value FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(value, n) WHERE e.n <= 50
    ) f ORDER BY CASE WHEN jsonb_typeof(f.value) = 'object' THEN f.value->>'fingerprint' END NULLS LAST LOOP
    CONTINUE WHEN jsonb_typeof(v_item) <> 'object';
    v_fingerprint := v_item->>'fingerprint';
    v_role := v_item->>'db_role';
    v_shape := left(coalesce(v_item->>'shape', ''), 240);
    CONTINUE WHEN v_fingerprint IS NULL OR v_fingerprint !~ '^[0-9a-f]{16}$';
    CONTINUE WHEN v_role IS NULL OR v_role NOT IN ('app', 'auth', 'worker', 'platform');
    CONTINUE WHEN char_length(v_shape) < 1;
    CONTINUE WHEN jsonb_typeof(v_item->'hits') IS DISTINCT FROM 'number'
      OR jsonb_typeof(v_item->'total_ms') IS DISTINCT FROM 'number'
      OR jsonb_typeof(v_item->'max_ms') IS DISTINCT FROM 'number';
    v_hits := LEAST(GREATEST(round((v_item->>'hits')::numeric), 1), 100000)::bigint;
    v_total := LEAST(GREATEST(round((v_item->>'total_ms')::numeric), 0), 3600000000)::bigint;
    v_max := LEAST(GREATEST(round((v_item->>'max_ms')::numeric), 0), 3600000)::integer;

    UPDATE ops_slow_queries SET hits = LEAST(hits, 9000000000000000000 - v_hits) + v_hits,
        total_ms = LEAST(total_ms, 9000000000000000000 - v_total) + v_total,
        max_ms = GREATEST(max_ms, v_max), last_seen_at = now()
      WHERE fingerprint = v_fingerprint;
    IF NOT FOUND THEN
      IF NOT v_pruned THEN
        DELETE FROM ops_slow_queries WHERE last_seen_at < now() - interval '14 days';
        v_pruned := true;
      END IF;
      IF (SELECT count(*) FROM ops_slow_queries) >= 300 THEN
        DELETE FROM ops_slow_queries WHERE fingerprint = (
          SELECT o.fingerprint FROM ops_slow_queries o ORDER BY o.last_seen_at, o.total_ms, o.fingerprint
          LIMIT 1 FOR UPDATE SKIP LOCKED);
      END IF;
      INSERT INTO ops_slow_queries AS q (fingerprint, db_role, shape, hits, total_ms, max_ms)
      VALUES (v_fingerprint, v_role, v_shape, v_hits, v_total, v_max)
      ON CONFLICT (fingerprint) DO UPDATE SET hits = LEAST(q.hits, 9000000000000000000 - EXCLUDED.hits) + EXCLUDED.hits,
        total_ms = LEAST(q.total_ms, 9000000000000000000 - EXCLUDED.total_ms) + EXCLUDED.total_ms,
        max_ms = GREATEST(q.max_ms, EXCLUDED.max_ms), last_seen_at = now();
    END IF;
    v_stored := v_stored + 1;
  END LOOP;
  RETURN v_stored;
END $$;
REVOKE ALL ON FUNCTION crm_ops_record_slow_queries(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_ops_record_slow_queries(jsonb) TO bodhinox_app, bodhinox_auth, bodhinox_worker;

-- The 50 statements with the most total time among those seen in the last 7 days.
CREATE FUNCTION crm_platform_slow_queries()
RETURNS TABLE(fingerprint text, db_role text, shape text, hits bigint, total_ms bigint, max_ms integer,
  first_seen_at timestamptz, last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT q.fingerprint, q.db_role, q.shape, q.hits, q.total_ms, q.max_ms, q.first_seen_at, q.last_seen_at
  FROM ops_slow_queries q WHERE q.last_seen_at > now() - interval '7 days'
  ORDER BY q.total_ms DESC, q.fingerprint LIMIT 50
$$;
REVOKE ALL ON FUNCTION crm_platform_slow_queries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_slow_queries() TO bodhinox_platform;
