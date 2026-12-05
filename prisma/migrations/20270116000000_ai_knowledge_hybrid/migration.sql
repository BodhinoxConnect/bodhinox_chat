-- Managed AI PR 8: true hybrid knowledge search.
--
-- match_ai_knowledge_hybrid: the top 20 of the semantic search (match_ai_knowledge_semantic_v3, vectors of
--   the current embedding model only) and the top 20 of the keyword search (match_ai_knowledge_fts_v2),
--   merged by reciprocal rank fusion: score = sum over the lists that found a chunk of 1 / (60 + rank).
--   Returns both raw scores (distance, rank) and both list positions per chunk, best first, at most 40.
--   Without a query vector (p_query_embedding NULL) only the keyword list is used.
--   SECURITY INVOKER and built only from the two existing searches, so every filter stays where it is:
--   RLS and app_account_id() decide the workspace, disabled sources are skipped, the customer audience sees
--   only customer-facing agent-level sources, staff sees what the member's role may read, and the worker
--   is refused the staff audience. Injection-marked chunks are dropped by the caller (knowledge.ts).
-- Read-only; no table changes.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION match_ai_knowledge_hybrid(p_account_id uuid, p_query text, p_query_embedding text, p_match_count integer,
  p_audience text, p_embedding_model text)
RETURNS TABLE(id uuid, document_id uuid, source_id uuid, content text, distance real, rank real,
  semantic_rank integer, lexical_rank integer, rrf_score double precision)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF p_audience IS NULL OR p_audience NOT IN ('customer','staff') THEN
    RAISE EXCEPTION 'Invalid knowledge audience' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH sem AS (
    SELECT s.id AS chunk_id, s.document_id AS doc_id, s.source_id AS src_id, s.content AS body, s.distance AS dist,
      (row_number() OVER (ORDER BY s.distance, s.id))::int AS pos
    FROM match_ai_knowledge_semantic_v3(p_account_id, p_query_embedding, 20, p_audience, p_embedding_model) s
    WHERE p_query_embedding IS NOT NULL
  ), lex AS (
    SELECT f.id AS chunk_id, f.document_id AS doc_id, f.source_id AS src_id, f.content AS body, f.rank AS score,
      (row_number() OVER (ORDER BY f.rank DESC, f.id))::int AS pos
    FROM match_ai_knowledge_fts_v2(p_account_id, p_query, 20, p_audience) f
  ), fused AS (
    SELECT COALESCE(sem.chunk_id, lex.chunk_id) AS chunk_id, COALESCE(sem.doc_id, lex.doc_id) AS doc_id,
      COALESCE(sem.src_id, lex.src_id) AS src_id, COALESCE(sem.body, lex.body) AS body,
      sem.dist, lex.score, sem.pos AS sem_pos, lex.pos AS lex_pos,
      (COALESCE(1.0 / (60 + sem.pos), 0) + COALESCE(1.0 / (60 + lex.pos), 0))::double precision AS rrf
    FROM sem FULL OUTER JOIN lex ON lex.chunk_id = sem.chunk_id
  )
  SELECT f.chunk_id, f.doc_id, f.src_id, f.body, f.dist, f.score, f.sem_pos, f.lex_pos, f.rrf FROM fused f
  ORDER BY f.rrf DESC, LEAST(f.sem_pos, f.lex_pos), f.sem_pos NULLS LAST, f.chunk_id
  LIMIT LEAST(GREATEST(p_match_count, 0), 40);
END $$;
REVOKE ALL ON FUNCTION match_ai_knowledge_hybrid(uuid, text, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION match_ai_knowledge_hybrid(uuid, text, text, integer, text, text) TO bodhinox_app, bodhinox_worker;
