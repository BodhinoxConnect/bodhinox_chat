-- ie-h: a Q&A knowledge source may be an "exact answer": its answer is sent word for word when a customer's message
-- matches the question or one of up to five other wordings. Off for every source; used only while
-- AI_EXACT_ANSWERS_ENABLED is "true". Constant defaults, so no table rewrite. The checks are validated in 20270313300100.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270313300000_ai_exact_answers, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_knowledge_sources
  ADD COLUMN exact_answer boolean NOT NULL DEFAULT false,
  ADD COLUMN alt_questions text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT ai_knowledge_sources_exact_answer_check CHECK (NOT exact_answer OR qa) NOT VALID,
  ADD CONSTRAINT ai_knowledge_sources_alt_questions_check CHECK (cardinality(alt_questions) <= 5
    AND array_position(alt_questions, NULL) IS NULL AND char_length(array_to_string(alt_questions, '')) <= 1500) NOT VALID;
COMMIT;
