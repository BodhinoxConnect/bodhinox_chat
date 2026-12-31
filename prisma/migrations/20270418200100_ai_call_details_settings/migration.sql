-- v3.4-b: the workspace switch for reading contact details from call transcripts, off, and the fields it looks for: "name", "email",
-- "company" or "custom:<custom field id>" (at most 10, checked by src/lib/ai/settings.ts). Additive: constant defaults, no rewrite.
-- The check is validated in 20270418200600.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200100_ai_call_details_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN call_details_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE ai_workspace_settings ADD COLUMN call_detail_fields jsonb NOT NULL DEFAULT '["name","email","company"]'::jsonb;
ALTER TABLE ai_workspace_settings ADD CONSTRAINT ai_workspace_settings_call_detail_fields_check
  CHECK (jsonb_typeof(call_detail_fields) = 'array' AND octet_length(call_detail_fields::text) <= 2000) NOT VALID;

COMMIT;
