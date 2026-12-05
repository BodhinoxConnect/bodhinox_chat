-- Validates the ai_usage_log CHECKs 20270105000000_ai_usage_cost added NOT VALID. VALIDATE CONSTRAINT
-- holds SHARE UPDATE EXCLUSIVE, so usage logging keeps writing during the scan. Every existing row
-- satisfies them (the new columns are NULL on old rows, and the mode list only widened). Additive.
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_key_source_check;
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_cost_check;
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_source_key_check;
