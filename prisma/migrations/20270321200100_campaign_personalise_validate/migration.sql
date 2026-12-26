-- v3.1-a: validates the checks 20270321200000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts
  VALIDATE CONSTRAINT broadcasts_missing_value_mode_check,
  VALIDATE CONSTRAINT broadcasts_person_media_kind_check;
COMMIT;
