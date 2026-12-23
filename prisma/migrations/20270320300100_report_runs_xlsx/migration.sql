-- v3.0-e: report files may be Excel ('xlsx'). Superset of the checks of 20261110101000_report_schedules_shares;
-- NOT VALID; validated in 20270320300200.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs DROP CONSTRAINT report_runs_format_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_runs ADD CONSTRAINT report_runs_format_check CHECK (format IN ('csv','pdf','xlsx')) NOT VALID;
ALTER TABLE report_runs DROP CONSTRAINT report_runs_object_key_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_runs ADD CONSTRAINT report_runs_object_key_check
  CHECK (object_key IS NULL OR (object_key ~ '^[0-9a-f-]{36}/reports/[0-9a-f-]{36}\.(csv|pdf|xlsx)$'
    AND right(object_key, length(format) + 1) = '.' || format)) NOT VALID;
COMMIT;
