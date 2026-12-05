-- Managed AI PR 4: knowledge embeddings on the platform's embedding settings, and which model made each vector.
--
-- ai_knowledge_chunks.embedding_model: the model that made the chunk's vector; NULL when the chunk has no
--   vector. Backfilled to 'text-embedding-3-small' (the only model used so far) one workspace at a time.
--   A vector the previous release writes during the deploy (embedding_model NULL) counts as
--   text-embedding-3-small everywhere below, so it is never lost to semantic search.
-- match_ai_knowledge_semantic_v3: v2 plus p_embedding_model; only vectors of that model are compared (a
--   query vector of one model means nothing against another's). The rest is found by keyword search.
--   SECURITY INVOKER: RLS and app_account_id() decide the workspace, as in v2.
-- crm_platform_embedding_reindex_count(model): how many workspaces hold vectors of another model, for the
--   console's "This re-indexes N workspaces". bodhinox_platform only. Counts only.
-- crm_platform_embedding_reindex_queue(email, reason): after the console saves an active embedding row,
--   queues one 'ai.embedding_reindex' job per such workspace in the same transaction (before the save is
--   acknowledged). The dedupe key holds the workspace, the model and the save's time, so a replayed save
--   queues nothing twice and a later change back to an older model still re-indexes. Jobs start 90 s
--   later (every server has dropped its 60 s settings cache by then) and 20 s apart, so the provider is
--   not hit by every workspace at once. Audited 'ai_settings.reindex_queued' (count only).
--   bodhinox_platform only.
-- Dimensions stay 1536 (vector(1536)); the console refuses a model that returns another size.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270113000000_embedding_model.
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_knowledge_chunks ADD COLUMN embedding_model text;

-- Owner policies for the backfill and the two definers below (FORCE RLS applies to the migration owner).
-- A superuser or BYPASSRLS owner (Railway's default) needs none: then nothing is created and no lock taken.
DO $$ DECLARE p record; BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    FOR p IN SELECT * FROM (VALUES ('SELECT'), ('UPDATE')) AS v(cmd) LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_policies x WHERE x.schemaname = 'public' AND x.tablename = 'ai_knowledge_chunks'
          AND current_user::name = ANY(x.roles) AND x.cmd IN (p.cmd, 'ALL')) THEN
        EXECUTE format('CREATE POLICY %I ON ai_knowledge_chunks FOR %s TO %I %s', 'embedding_model_owner_' || lower(p.cmd), p.cmd, current_user, CASE p.cmd WHEN 'UPDATE' THEN 'USING (true) WITH CHECK (true)' ELSE 'USING (true)' END); -- additive-exception: owner-only policies for the backfill and the definers, skipped for a superuser owner
      END IF;
    END LOOP;
  END IF;
END $$;

-- Backfill, one workspace per statement: every update names its own account_id.
DO $$ DECLARE a uuid; BEGIN
  FOR a IN SELECT DISTINCT account_id FROM ai_knowledge_chunks WHERE embedding IS NOT NULL AND embedding_model IS NULL LOOP
    UPDATE ai_knowledge_chunks SET embedding_model = 'text-embedding-3-small'
      WHERE account_id = a AND embedding IS NOT NULL AND embedding_model IS NULL;
  END LOOP;
END $$;

CREATE FUNCTION match_ai_knowledge_semantic_v3(p_account_id uuid, p_query_embedding text, p_match_count integer, p_audience text,
  p_embedding_model text)
RETURNS TABLE(id uuid, document_id uuid, source_id uuid, content text, distance real)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF p_audience IS NULL OR p_audience NOT IN ('customer','staff') THEN
    RAISE EXCEPTION 'Invalid knowledge audience' USING ERRCODE = '22023';
  END IF;
  IF p_embedding_model IS NULL OR char_length(p_embedding_model) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Invalid embedding model' USING ERRCODE = '22023';
  END IF;
  IF p_audience = 'staff' AND current_user = 'bodhinox_worker' THEN
    RAISE EXCEPTION 'The staff knowledge audience requires a member session' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.id, c.document_id, d.source_id, c.content, (c.embedding <=> p_query_embedding::vector(1536))::real
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.account_id = c.account_id AND d.id = c.document_id
  LEFT JOIN ai_knowledge_sources src ON src.account_id = d.account_id AND src.id = d.source_id
  WHERE c.account_id = p_account_id AND p_account_id = app_account_id() AND c.embedding IS NOT NULL
    AND COALESCE(c.embedding_model, 'text-embedding-3-small') = p_embedding_model
    AND (src.id IS NULL OR src.status <> 'disabled')
    AND CASE WHEN p_audience = 'customer'
      THEN (src.id IS NULL OR (src.customer_facing AND src.min_role = 'agent'))
      ELSE (src.id IS NULL OR app_write_allowed(src.min_role)) END
  ORDER BY c.embedding <=> p_query_embedding::vector(1536)
  LIMIT LEAST(GREATEST(p_match_count, 0), 100);
END $$;
REVOKE ALL ON FUNCTION match_ai_knowledge_semantic_v3(uuid, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION match_ai_knowledge_semantic_v3(uuid, text, integer, text, text) TO bodhinox_app, bodhinox_worker;

CREATE FUNCTION crm_platform_embedding_reindex_count(p_model text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT count(DISTINCT c.account_id)::int FROM ai_knowledge_chunks c
  WHERE c.embedding IS NOT NULL AND COALESCE(c.embedding_model, 'text-embedding-3-small') IS DISTINCT FROM p_model
$$;
REVOKE ALL ON FUNCTION crm_platform_embedding_reindex_count(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_embedding_reindex_count(text) TO bodhinox_platform;

CREATE FUNCTION crm_platform_embedding_reindex_queue(p_admin_email text, p_reason text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s platform_ai_settings%ROWTYPE; a uuid; n integer := 0; generation text;
BEGIN
  IF p_admin_email IS NULL OR p_admin_email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  SELECT * INTO s FROM platform_ai_settings WHERE kind = 'embedding';
  IF NOT FOUND OR s.status <> 'active' THEN RETURN 0; END IF;
  generation := floor(extract(epoch FROM s.updated_at) * 1000000)::bigint::text;
  FOR a IN SELECT DISTINCT c.account_id FROM ai_knowledge_chunks c
      WHERE c.embedding IS NOT NULL AND COALESCE(c.embedding_model, 'text-embedding-3-small') <> s.model
      ORDER BY c.account_id LOOP
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
      VALUES ('ai.embedding_reindex', a, jsonb_build_object('model', s.model, 'generation', generation, 'step', 0),
        'ai-embed-reindex:' || a::text || ':' || generation || ':0',
        now() + interval '90 seconds' + n * interval '20 seconds', 5)
      ON CONFLICT (dedupe_key) DO NOTHING;
    n := n + 1;
  END LOOP;
  IF n > 0 THEN
    INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
      VALUES (lower(trim(p_admin_email)), 'ai_settings.reindex_queued', 'embedding', left(trim(p_reason), 1000),
        jsonb_build_object('model', s.model, 'workspaces', n));
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION crm_platform_embedding_reindex_queue(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_embedding_reindex_queue(text, text) TO bodhinox_platform;
