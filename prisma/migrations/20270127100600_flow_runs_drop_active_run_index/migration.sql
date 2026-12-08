-- P3 row 10a: drop the old one-active-run-per-conversation index, now that
-- idx_one_active_chat_run_per_conversation (20270127100400) guards chat runs. Dropped CONCURRENTLY so
-- flow_runs writes never wait on it; a single statement on purpose.
-- Rollback (only if the new index misbehaves): archive the event runs active at that moment, then
-- re-create the original index CONCURRENTLY in a follow-up migration (runbook: docs/deployment/railway.md).
DROP INDEX CONCURRENTLY idx_one_active_run_per_conversation; -- additive-exception: superseded by idx_one_active_chat_run_per_conversation (20270127100400), which chat runs keep
