-- Backlog 92: validates the checks 20270411041500 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_header_media_url_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_waiting_reason_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_pause_reason_check;
COMMIT;
