-- A03 (196): validates the checks of 20270413200000 (reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE saved_filters VALIDATE CONSTRAINT saved_filters_default_shared_check;
ALTER TABLE saved_filters VALIDATE CONSTRAINT saved_filters_folder_check;
COMMIT;
