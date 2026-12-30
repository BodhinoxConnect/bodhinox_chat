-- v3.4-b: one more ai_usage_log mode, for reading contact details from a call transcript.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200200_ai_usage_log_call_details_mode.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The eleven modes of 20270223400030_ai_usage_log_transcribe_mode plus call_details. Validated in 20270418200700.
ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow 'call_details'; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding','rewrite','transcribe','call_details')) NOT VALID;

COMMIT;
