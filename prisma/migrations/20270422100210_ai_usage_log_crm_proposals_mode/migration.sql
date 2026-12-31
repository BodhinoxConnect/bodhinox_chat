-- v3.4-e: one more ai_usage_log mode, for reading CRM values from a customer's messages.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100210_ai_usage_log_crm_proposals_mode.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The twelve modes of 20270418200200_ai_usage_log_call_details_mode plus crm_proposals. Validated in 20270422100310.
ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow 'crm_proposals'; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding','rewrite','transcribe','call_details','crm_proposals')) NOT VALID;

COMMIT;
