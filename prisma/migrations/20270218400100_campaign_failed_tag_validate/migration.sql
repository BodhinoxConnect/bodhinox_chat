-- v1.3-p: validates the failure tag key added NOT VALID (reads broadcasts without blocking writes).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_failed_tag_fkey;
COMMIT;
