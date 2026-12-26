-- Backlog 341: validates the check 20270410170000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE coupons VALIDATE CONSTRAINT coupons_one_time_limits_check;
COMMIT;
