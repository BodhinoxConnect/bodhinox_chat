-- v1.5-a: one more ai_usage_log mode for voice note transcripts.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The ten modes of 20270218100010_ai_rewrite_usage_mode plus transcribe. Validated in 20270223400110.
ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow 'transcribe'; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding','rewrite','transcribe')) NOT VALID;

COMMIT;
