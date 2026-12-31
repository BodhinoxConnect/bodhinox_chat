-- v3.4-b: an admin may let the AI take a tag off a contact, and says when. Off for every tag; the code reads it only while
-- AI_CONTACT_DETAILS_V2_ENABLED is on. Additive: a constant default, no rewrite. The checks are validated in 20270418200600.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200000_tags_ai_may_remove.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tags ADD COLUMN ai_may_remove boolean NOT NULL DEFAULT false;
ALTER TABLE tags ADD COLUMN ai_remove_when text;
ALTER TABLE tags ADD CONSTRAINT tags_ai_remove_when_check
  CHECK (ai_remove_when IS NULL OR char_length(ai_remove_when) BETWEEN 1 AND 160) NOT VALID;
ALTER TABLE tags ADD CONSTRAINT tags_ai_may_remove_needs_when_check
  CHECK (NOT ai_may_remove OR ai_remove_when IS NOT NULL) NOT VALID;

COMMIT;
