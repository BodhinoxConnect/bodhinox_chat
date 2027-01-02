-- Backlog 290: validates the check of 20270429100000 (every row is NULL). Reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270429100100_api_key_access_level_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE api_keys VALIDATE CONSTRAINT api_keys_access_level_check;
COMMIT;
