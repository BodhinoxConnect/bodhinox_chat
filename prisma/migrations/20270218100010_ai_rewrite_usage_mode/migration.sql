-- v1.3-g: one more ai_usage_log mode for Polish.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The nine modes of 20270107000000_ai_usage_cost plus rewrite. Validated in 20270218100100.
ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow rewrite; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding','rewrite')) NOT VALID;

COMMIT;
