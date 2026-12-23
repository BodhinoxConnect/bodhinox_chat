-- v3.1-a: validates the check 20270321200200 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_recipients VALIDATE CONSTRAINT broadcast_recipients_header_media_url_check;
COMMIT;
