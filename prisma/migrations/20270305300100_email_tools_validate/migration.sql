-- v2.4-g: validates the web_forms email tool field check added NOT VALID in 20270305300000_email_tools.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270305300100_email_tools_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE web_forms VALIDATE CONSTRAINT web_forms_email_tool_fields_check;
COMMIT;
