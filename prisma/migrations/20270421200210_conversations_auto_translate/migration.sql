-- v3.4-c: one chat's own choice: true or false; NULL follows the workspace. A nullable column without a default: no table rewrite.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations ADD COLUMN auto_translate boolean;

COMMIT;
