-- v3.4-a: when the team was told that this contact is a hot lead. The memory of "at most once in 7 days"; it goes and moves with the
-- assessment (erasure, merge). Set by the worker only, which may already update the table. Additive: nullable, no rewrite.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420200100_ai_assessments_hot_alert.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_assessments ADD COLUMN hot_alerted_at timestamptz;
COMMIT;
