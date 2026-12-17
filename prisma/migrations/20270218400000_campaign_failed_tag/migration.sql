-- v1.3-p: a tag for contacts whose campaign message fails (behind CAMPAIGN_FAILURE_TAG_ENABLED).
--
-- broadcasts.failed_tag_id: the tag (this workspace's, by the composite key); deleting the tag clears it.
-- broadcasts.failed_tag_invalid_only: tag only contacts Meta says cannot receive the message (error 131026).
-- The keys and the table broadcast_failed_tags come in the next four files, one parent table each: adding a key locks the
-- table it points at, and locks on two of them in one transaction could deadlock with live traffic.
-- Additive: nullable or defaulted columns (no table rewrite).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN failed_tag_id uuid, ADD COLUMN failed_tag_invalid_only boolean NOT NULL DEFAULT false;

COMMIT;
