-- v1.4-m: validates the status check re-added NOT VALID in 20270223100020 (reads the table without blocking writes;
-- every existing row passed the narrower list).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients VALIDATE CONSTRAINT broadcast_recipients_status_check;

COMMIT;
