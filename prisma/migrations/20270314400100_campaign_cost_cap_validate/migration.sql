-- ie-e: validates the checks 20270314400000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts
  VALIDATE CONSTRAINT broadcasts_pause_reason_check,
  VALIDATE CONSTRAINT broadcasts_cost_cap_minor_check,
  VALIDATE CONSTRAINT broadcasts_cost_cap_hit_check;
COMMIT;
