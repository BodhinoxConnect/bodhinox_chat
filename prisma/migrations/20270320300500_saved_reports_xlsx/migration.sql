-- v3.0-e: a saved report's own file type may be Excel. Superset; NOT VALID; validated in 20270320300600.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE analytics_saved_reports DROP CONSTRAINT analytics_saved_reports_format_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE analytics_saved_reports ADD CONSTRAINT analytics_saved_reports_format_check CHECK (format IN ('csv','pdf','xlsx')) NOT VALID;
COMMIT;
