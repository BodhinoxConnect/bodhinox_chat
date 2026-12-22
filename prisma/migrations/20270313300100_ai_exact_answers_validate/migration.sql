-- ie-h: validates the exact answer checks of 20270313300000 (no lock that blocks reads or writes of the table).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270313300100_ai_exact_answers_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_knowledge_sources VALIDATE CONSTRAINT ai_knowledge_sources_exact_answer_check;
ALTER TABLE ai_knowledge_sources VALIDATE CONSTRAINT ai_knowledge_sources_alt_questions_check;
COMMIT;
