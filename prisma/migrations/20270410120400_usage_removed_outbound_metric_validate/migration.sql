-- A01 feature 225: checks the existing usage_counters rows (reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE usage_counters VALIDATE CONSTRAINT usage_counters_metric_check;
COMMIT;
