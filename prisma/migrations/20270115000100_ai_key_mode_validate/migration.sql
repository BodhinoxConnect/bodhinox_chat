-- Validates the ai_configs CHECKs 20270115000000_ai_key_mode added NOT VALID. VALIDATE CONSTRAINT holds
-- SHARE UPDATE EXCLUSIVE, so saves keep working during the scan. Every existing row satisfies them
-- (key_mode defaulted to 'own'; the api_key check only widened). Additive.
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_configs VALIDATE CONSTRAINT ai_configs_key_mode_check;
ALTER TABLE ai_configs VALIDATE CONSTRAINT ai_configs_api_key_or_managed_check;
