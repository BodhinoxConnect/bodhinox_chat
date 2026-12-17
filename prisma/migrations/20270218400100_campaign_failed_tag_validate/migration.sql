-- v1.3-p: validates the three failure tag keys added NOT VALID (reads broadcasts without blocking writes).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_failed_tag_fkey;
ALTER TABLE broadcast_failed_tags VALIDATE CONSTRAINT broadcast_failed_tags_account_id_contact_tag_id_fkey;
ALTER TABLE broadcast_failed_tags VALIDATE CONSTRAINT broadcast_failed_tags_account_id_broadcast_id_fkey;
COMMIT;
