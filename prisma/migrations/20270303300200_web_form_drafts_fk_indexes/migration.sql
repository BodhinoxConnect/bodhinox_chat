-- v2.4-f (wave 25 review): indexes for the contact and conversation foreign keys of web_form_drafts, so deleting or
-- merging a contact and deleting a conversation do not scan the table. Plain CREATE INDEX: the table is new and empty in
-- production. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270303300200_web_form_drafts_fk_indexes.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX web_form_drafts_contact_idx ON web_form_drafts(account_id, contact_id); -- additive-exception: web_form_drafts is new (v2.4-f) and empty in production
CREATE INDEX web_form_drafts_conversation_idx ON web_form_drafts(account_id, conversation_id); -- additive-exception: web_form_drafts is new (v2.4-f) and empty in production
COMMIT;
